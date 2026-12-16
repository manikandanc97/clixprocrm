import { Prisma, PrismaClient } from '@prisma/client';
import * as dotenv from 'dotenv';
import * as path from 'path';

// Load environment variables when executed as a CLI script
if (require.main === module) {
  dotenv.config({ path: path.resolve(__dirname, '../.env.local') });
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
}

export interface BootstrapSuperAdminOptions {
  canonicalEmail?: string;
  defaultName?: string;
  log?: (message: string) => void;
}

export interface BootstrapSuperAdminResult {
  superAdminUserId: string;
  email: string;
  preservedMembership: {
    tenantId: string;
    tenantSlug: string;
    isOrgOwner: boolean;
  } | null;
  demotedCount: number;
  alreadyDesignated: boolean;
}

export async function bootstrapSuperAdmin(
  prisma: PrismaClient,
  options: BootstrapSuperAdminOptions = {},
): Promise<BootstrapSuperAdminResult> {
  const canonicalEmail = (
    options.canonicalEmail ||
    process.env.SUPER_ADMIN_EMAIL ||
    'manibct1817@gmail.com'
  )
    .toLowerCase()
    .trim();
  const defaultName =
    options.defaultName ||
    process.env.SUPER_ADMIN_NAME ||
    'ClixPro Platform Admin';
  const log = options.log || console.log;

  log('==========================================');
  log('Controlled Platform Super Admin Bootstrap');
  log('==========================================');

  // 1. Verify the target user exists in Supabase auth.users with verified email and Google provider
  const authRows: Array<{
    id: string;
    email: string;
    email_confirmed_at: Date | null;
    raw_app_meta_data: Record<string, unknown> | null;
  }> = await prisma.$queryRawUnsafe(
    `SELECT id, email, email_confirmed_at, raw_app_meta_data FROM auth.users WHERE LOWER(email) = LOWER($1) LIMIT 1;`,
    canonicalEmail,
  );

  if (!authRows || authRows.length === 0) {
    throw new Error(
      `Target Super Admin ${canonicalEmail} does not exist in Supabase auth.users. They must sign in with Google once before bootstrap.`,
    );
  }

  const authUser = authRows[0];
  if (!authUser.email_confirmed_at) {
    throw new Error(
      `Target Super Admin ${canonicalEmail} does not have a verified email in auth.users.`,
    );
  }

  const rawProvider = authUser.raw_app_meta_data?.provider;
  const provider =
    typeof rawProvider === 'string' ? rawProvider.toLowerCase() : '';
  const providers = Array.isArray(authUser.raw_app_meta_data?.providers)
    ? authUser.raw_app_meta_data.providers.map((p: unknown) =>
        String(p).toLowerCase(),
      )
    : [];
  if (provider !== 'google' && !providers.includes('google')) {
    throw new Error(
      `Target Super Admin ${canonicalEmail} must have a verified Google OAuth identity.`,
    );
  }

  const mfaRows: Array<{ has_verified_factor: boolean }> =
    await prisma.$queryRawUnsafe(
      `SELECT EXISTS (
         SELECT 1
         FROM auth.mfa_factors
         WHERE user_id = $1::uuid AND status = 'verified'
       ) AS has_verified_factor;`,
      authUser.id,
    );

  if (!mfaRows[0]?.has_verified_factor) {
    throw new Error(
      `Target Super Admin ${canonicalEmail} must enroll and verify MFA before bootstrap.`,
    );
  }

  const mappedUser = await prisma.user.findFirst({
    where: { email: { equals: canonicalEmail, mode: 'insensitive' } },
    select: { id: true, email: true, status: true, deletedAt: true },
  });

  if (mappedUser && mappedUser.id !== authUser.id) {
    throw new Error(
      `CRM user mapping mismatch for ${canonicalEmail}. Expected Supabase UUID ${authUser.id}, found ${mappedUser.id}. Reconcile the mapping explicitly before bootstrap.`,
    );
  }

  if (
    mappedUser &&
    (mappedUser.status !== 'ACTIVE' || mappedUser.deletedAt !== null)
  ) {
    throw new Error(
      `CRM user ${canonicalEmail} is inactive or deleted. Restore the account through the approved recovery process before bootstrap.`,
    );
  }

  // 2. Atomically demote any other Super Admin(s) and bind privilege to verified UUID
  //    while preserving the user's verified own-company membership and ownership.
  let preservedMembership: BootstrapSuperAdminResult['preservedMembership'] =
    null;
  let demotedCount = 0;
  let alreadyDesignated = false;

  await prisma.$transaction(
    async (tx) => {
      const activeMemberships = await tx.tenantUser.findMany({
        where: { userId: authUser.id, status: 'ACTIVE' },
        select: {
          id: true,
          tenantId: true,
          isOrgOwner: true,
          tenant: {
            select: {
              id: true,
              name: true,
              slug: true,
              status: true,
              type: true,
              isPlatformTenant: true,
            },
          },
        },
      });

      if (activeMemberships.length > 1) {
        throw new Error(
          `Target Super Admin ${canonicalEmail} has ${activeMemberships.length} active company memberships; single-active-company constraint violated. Resolve conflicting memberships before bootstrap.`,
        );
      }

      if (activeMemberships.length === 1) {
        const ownMembership = activeMemberships[0];
        preservedMembership = {
          tenantId: ownMembership.tenantId,
          tenantSlug: ownMembership.tenant.slug,
          isOrgOwner: ownMembership.isOrgOwner,
        };
        log(
          `  ✓ Preserving verified own-company membership: ${ownMembership.tenant.slug} (isOrgOwner=${ownMembership.isOrgOwner})`,
        );
      }

      const targetUser = await tx.user.findUnique({
        where: { id: authUser.id },
        select: {
          id: true,
          email: true,
          status: true,
          deletedAt: true,
          isSuperAdmin: true,
        },
      });

      if (targetUser && targetUser.email.toLowerCase() !== canonicalEmail) {
        throw new Error(
          `Supabase UUID ${authUser.id} is already mapped to a different CRM email. Reconcile the identity mapping before bootstrap.`,
        );
      }

      if (
        targetUser &&
        (targetUser.status !== 'ACTIVE' || targetUser.deletedAt !== null)
      ) {
        throw new Error(
          `CRM user ${canonicalEmail} became inactive or deleted during bootstrap preflight.`,
        );
      }

      alreadyDesignated = Boolean(targetUser?.isSuperAdmin);

      if (!targetUser) {
        await tx.user.create({
          data: {
            id: authUser.id,
            email: canonicalEmail,
            name: defaultName,
            isSuperAdmin: false,
            status: 'ACTIVE',
          },
        });
      }

      const secondaryAdmins = await tx.user.findMany({
        where: {
          isSuperAdmin: true,
          id: { not: authUser.id },
        },
      });

      for (const sec of secondaryAdmins) {
        await tx.user.update({
          where: { id: sec.id },
          data: { isSuperAdmin: false },
        });
        await tx.auditLog.create({
          data: {
            userId: authUser.id,
            targetUserId: sec.id,
            action: 'SUPER_ADMIN_REVOKED',
            module: 'SuperAdmin',
            details: {
              previousEmail: sec.email,
              reason:
                'Controlled bootstrap transfer to verified Google Super Admin',
            },
          },
        });
        demotedCount += 1;
        log(`  ✓ Demoted prior Super Admin: ${sec.email}`);
      }

      if (!alreadyDesignated) {
        await tx.user.update({
          where: { id: authUser.id },
          data: { isSuperAdmin: true },
        });

        await tx.auditLog.create({
          data: {
            userId: authUser.id,
            targetUserId: authUser.id,
            action: 'SUPER_ADMIN_DESIGNATED',
            module: 'SuperAdmin',
            details: {
              email: canonicalEmail,
              supabaseUserId: authUser.id,
              provider: 'google',
              mfaRequired: true,
              preservedMembershipTenantId:
                preservedMembership?.tenantId ?? null,
            },
          },
        });
      }

      // Keep Supabase metadata synchronized in the same database transaction.
      await tx.$executeRawUnsafe(
        `UPDATE auth.users
         SET raw_user_meta_data = jsonb_set(COALESCE(raw_user_meta_data, '{}'::jsonb), '{isSuperAdmin}', 'false'::jsonb)
         WHERE id <> $1::uuid AND COALESCE(raw_user_meta_data->>'isSuperAdmin', 'false') = 'true';`,
        authUser.id,
      );
      await tx.$executeRawUnsafe(
        `UPDATE auth.users
         SET raw_user_meta_data = jsonb_set(COALESCE(raw_user_meta_data, '{}'::jsonb), '{isSuperAdmin}', 'true'::jsonb)
         WHERE id = $1::uuid;`,
        authUser.id,
      );
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );

  // Summary of all Super Admins
  const allSuperAdmins = await prisma.user.findMany({
    where: { isSuperAdmin: true },
    select: {
      id: true,
      email: true,
      name: true,
      status: true,
      isSuperAdmin: true,
    },
  });

  log('\n==========================================');
  log('Active Super Admins in ClixPro CRM:');
  log('==========================================');
  allSuperAdmins.forEach((admin, i) => {
    log(
      `${i + 1}. ${admin.email} (${admin.name || 'No Name'}) - ID: ${admin.id} [${admin.status}]`,
    );
  });
  log('==========================================\n');

  return {
    superAdminUserId: authUser.id,
    email: canonicalEmail,
    preservedMembership,
    demotedCount,
    alreadyDesignated,
  };
}

if (require.main === module) {
  const prisma = new PrismaClient();
  bootstrapSuperAdmin(prisma)
    .catch((e) => {
      console.error('Error seeding Super Admin:', e);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
