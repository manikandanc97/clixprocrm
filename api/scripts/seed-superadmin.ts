import { Prisma, PrismaClient } from '@prisma/client';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import * as dotenv from 'dotenv';
import * as path from 'path';

// Load environment variables
dotenv.config({ path: path.resolve(__dirname, '../.env.local') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const prisma = new PrismaClient();

async function seedAdminForEmail(
  supabase: SupabaseClient | null,
  email: string,
  name: string,
  password?: string,
) {
  console.log(`\nProcessing Super Admin privileges for: ${email}...`);

  let authUserId: string | null = null;

  // 1. First check if user exists in Supabase auth.users via direct database query
  try {
    const authRows: Array<{ id: string; email: string }> =
      await prisma.$queryRawUnsafe(
        `SELECT id, email FROM auth.users WHERE LOWER(email) = LOWER($1) LIMIT 1;`,
        email,
      );

    if (authRows && authRows.length > 0) {
      authUserId = authRows[0].id;
      console.log(`Found existing Supabase auth user with ID: ${authUserId}`);

      // Update Supabase auth user metadata directly in DB
      await prisma.$queryRawUnsafe(
        `UPDATE auth.users 
         SET raw_user_meta_data = jsonb_set(
           COALESCE(raw_user_meta_data, '{}'::jsonb), 
           '{isSuperAdmin}', 
           'true'::jsonb
         )
         WHERE id = $1::uuid;`,
        authUserId,
      );
    }
  } catch (dbErr: unknown) {
    const msg = dbErr instanceof Error ? dbErr.message : String(dbErr);
    console.warn(`Direct auth.users query notice: ${msg}`);
  }

  // 2. Synchronize Supabase Admin auth credentials (password, metadata, confirmation)
  if (supabase) {
    try {
      if (authUserId) {
        if (password) {
          await supabase.auth.admin.updateUserById(authUserId, {
            password,
            email_confirm: true,
            user_metadata: { name, isSuperAdmin: true },
          });
          console.log(`✓ Synchronized Supabase auth password for: ${email}`);
        }
      } else {
        const { data: listData } = await supabase.auth.admin.listUsers({ perPage: 1000 });
        const existing = listData?.users?.find(
          (u: { email?: string }) => u.email?.toLowerCase() === email.toLowerCase(),
        );

        if (existing) {
          authUserId = existing.id;
          if (password) {
            await supabase.auth.admin.updateUserById(authUserId, {
              password,
              email_confirm: true,
              user_metadata: { name, isSuperAdmin: true },
            });
            console.log(`✓ Synchronized Supabase auth password for: ${email}`);
          }
        } else if (password) {
          const { data, error } = await supabase.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            user_metadata: { name, isSuperAdmin: true },
          });
          if (!error && data?.user) {
            authUserId = data.user.id;
            console.log(`Created Supabase auth user: ${email} (${authUserId})`);
          }
        }
      }
    } catch (apiErr: unknown) {
      const msg = apiErr instanceof Error ? apiErr.message : String(apiErr);
      console.warn(`Supabase Admin API note: ${msg}`);
    }
  }

  // 3. Upsert user in Prisma
  if (authUserId) {
    // Check if user already exists with a different ID (e.g. created previously by seed)
    const existingPrismaUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingPrismaUser && existingPrismaUser.id !== authUserId) {
      // Update ID to match Supabase auth ID
      await prisma.user.delete({ where: { id: existingPrismaUser.id } }).catch(() => {});
    }

    const dbUser = await prisma.user.upsert({
      where: { email },
      update: {
        id: authUserId,
        name: existingPrismaUser?.name || name,
        isSuperAdmin: true,
        status: 'ACTIVE',
      },
      create: {
        id: authUserId,
        email,
        name,
        isSuperAdmin: true,
        status: 'ACTIVE',
      },
    });

    console.log(`✓ Super Admin synchronized in database: ${dbUser.email} (ID: ${dbUser.id})`);
  } else {
    const dbUser = await prisma.user.upsert({
      where: { email },
      update: {
        isSuperAdmin: true,
        status: 'ACTIVE',
      },
      create: {
        email,
        name,
        isSuperAdmin: true,
        status: 'ACTIVE',
      },
    });
    console.log(`✓ Super Admin updated in Prisma: ${dbUser.email} (ID: ${dbUser.id})`);
  }
}

async function main() {
  const canonicalEmail = (process.env.SUPER_ADMIN_EMAIL || 'manibct1817@gmail.com').toLowerCase().trim();
  const defaultName = process.env.SUPER_ADMIN_NAME || 'ClixPro Platform Admin';

  console.log('==========================================');
  console.log('Controlled Platform Super Admin Bootstrap');
  console.log('==========================================');

  // 1. Verify the target user exists in Supabase auth.users with verified email and Google provider
  const authRows: Array<{
    id: string;
    email: string;
    email_confirmed_at: Date | null;
    raw_app_meta_data: any;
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
    throw new Error(`Target Super Admin ${canonicalEmail} does not have a verified email in auth.users.`);
  }

  const provider = String(authUser.raw_app_meta_data?.provider || '').toLowerCase();
  const providers = Array.isArray(authUser.raw_app_meta_data?.providers)
    ? authUser.raw_app_meta_data.providers.map((p: any) => String(p).toLowerCase())
    : [];
  if (provider !== 'google' && !providers.includes('google')) {
    throw new Error(`Target Super Admin ${canonicalEmail} must have a verified Google OAuth identity.`);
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

  // 2. Atomically demote previous Super Admin(s), bind privilege to verified UUID,
  //    separate from normal company memberships, and audit all changes.
  await prisma.$transaction(async (tx) => {
    const activeMemberships = await tx.tenantUser.findMany({
      where: { userId: authUser.id, status: 'ACTIVE' },
      select: {
        tenantId: true,
        isOrgOwner: true,
        tenant: { select: { name: true } },
      },
    });

    for (const membership of activeMemberships) {
      if (!membership.isOrgOwner) continue;

      const otherActiveOwners = await tx.tenantUser.count({
        where: {
          tenantId: membership.tenantId,
          userId: { not: authUser.id },
          status: 'ACTIVE',
          isOrgOwner: true,
        },
      });

      if (otherActiveOwners === 0) {
        throw new Error(
          `Cannot deactivate ${canonicalEmail}'s membership in ${membership.tenant.name}: it would leave the company without an active owner. Transfer company ownership first.`,
        );
      }
    }

    const targetUser = await tx.user.findUnique({
      where: { id: authUser.id },
      select: { id: true, email: true, status: true, deletedAt: true },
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
            reason: 'Controlled bootstrap transfer to verified Google Super Admin',
          },
        },
      });
      console.log(`  ✓ Demoted prior Super Admin: ${sec.email}`);
    }

    await tx.user.update({
      where: { id: authUser.id },
      data: { isSuperAdmin: true },
    });

    // Separate platform administration from normal company membership (preserve history as INACTIVE)
    const deactivated = await tx.tenantUser.updateMany({
      where: { userId: authUser.id, status: 'ACTIVE' },
      data: { status: 'INACTIVE', isOrgOwner: false },
    });
    if (deactivated.count > 0) {
      console.log(`  ✓ Deactivated ${deactivated.count} company membership(s) to keep platform admin separate`);
    }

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
        },
      },
    });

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
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  // Summary of all Super Admins
  const allSuperAdmins = await prisma.user.findMany({
    where: { isSuperAdmin: true },
    select: { id: true, email: true, name: true, status: true, isSuperAdmin: true },
  });

  console.log('\n==========================================');
  console.log('Active Super Admins in ClixPro CRM:');
  console.log('==========================================');
  allSuperAdmins.forEach((admin, i) => {
    console.log(`${i + 1}. ${admin.email} (${admin.name || 'No Name'}) - ID: ${admin.id} [${admin.status}]`);
  });
  console.log('==========================================\n');
}

main()
  .catch((e) => {
    console.error('Error seeding Super Admin:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
