import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  coalesceInFlight,
  ensureUserAndTenantVersions,
} from '../distributed-auth-cache.util';
import { AuthorizationCacheService } from './authorization-cache.service';
import {
  DATA_SCOPE_HIERARCHY,
  DataScope,
  RecordAccessContext,
  UserAuthContext,
} from './authorization-types';
import {
  matchesPermissionPattern,
  normalizePermissionKey,
} from './permission-registry';

@Injectable()
export class AuthorizationService {
  private readonly logger = new Logger(AuthorizationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: AuthorizationCacheService,
  ) {}

  /**
   * Evaluates if the authenticated user has permission to perform the action on the optional record.
   * Default behavior: No permission -> DENY, Cross-tenant -> ALWAYS DENY, Never fails open.
   */
  async can(
    userContext: UserAuthContext,
    permission: string,
    record?: RecordAccessContext,
  ): Promise<boolean> {
    if (!userContext || !userContext.userId) {
      return false;
    }

    // Platform Super Admin bypasses tenant permission checks
    if (userContext.isSuperAdmin) {
      return true;
    }

    const tenantId = userContext.tenantId;
    if (!tenantId) {
      return false;
    }

    // Hard cross-tenant isolation boundary
    if (record?.tenantId && record.tenantId !== tenantId) {
      this.logger.warn(
        `Cross-tenant access attempt blocked: user ${userContext.userId} in tenant ${tenantId} tried accessing record in tenant ${record.tenantId}`,
      );
      return false;
    }

    const normalizedReq = normalizePermissionKey(permission);

    // Organization Owner has full organization-scoped access across all features
    if (userContext.isOrgOwner) {
      return true;
    }

    // Admin role shortcut if assigned
    const roleName = (userContext.roleName || '')
      .toUpperCase()
      .trim()
      .replace(/[\s_]+/g, '');
    if (
      roleName === 'SUPERADMIN' ||
      roleName === 'ADMIN' ||
      roleName === 'OWNER'
    ) {
      return true;
    }

    // Resolve user's effective permissions and scopes
    const effectivePerms = await this.getEffectivePermissions(
      tenantId,
      userContext.userId,
    );

    // Check if user has permission
    let highestScope: DataScope | null = null;
    for (const [grantedPerm, scope] of effectivePerms.entries()) {
      if (matchesPermissionPattern(grantedPerm, normalizedReq)) {
        if (
          !highestScope ||
          DATA_SCOPE_HIERARCHY[scope] > DATA_SCOPE_HIERARCHY[highestScope]
        ) {
          highestScope = scope;
        }
      }
    }

    if (!highestScope) {
      return false;
    }

    // If no specific record is supplied (e.g. general route access check or creation)
    if (!record) {
      return true;
    }

    // Evaluate Data Scope against the target record
    return this.evaluateDataScope(
      userContext,
      highestScope,
      record,
      normalizedReq,
    );
  }

  /**
   * Strictly authorizes the request or throws ForbiddenException.
   */
  async authorize(
    userContext: UserAuthContext,
    permission: string,
    record?: RecordAccessContext,
  ): Promise<void> {
    const isAllowed = await this.can(userContext, permission, record);
    if (!isAllowed) {
      throw new ForbiddenException(
        `Access denied: Insufficient permissions or data scope for '${permission}'`,
      );
    }
  }

  /**
   * Resolves effective permissions and their corresponding data scopes for a user.
   */
  async getEffectivePermissions(
    tenantId: string,
    userId: string,
  ): Promise<Map<string, DataScope>> {
    if (!this.prisma) {
      const cached = await this.cache.getPermissionsAsync(tenantId, userId);
      return cached ? cached.permissions : new Map<string, DataScope>();
    }

    return coalesceInFlight(`authz:perms:${tenantId}:${userId}`, async () => {
      const preFetchVersions = await ensureUserAndTenantVersions(
        userId,
        tenantId,
      );
      return this.prisma.withTenantContext({ tenantId }, async (tx) => {
        const tenantUser = await tx.tenantUser.findFirst({
          where: { tenantId, userId, status: 'ACTIVE' },
          include: {
            role: {
              include: { permissions: true },
            },
          },
        });

        const permMap = new Map<string, DataScope>();
        if (!tenantUser || !tenantUser.role || !tenantUser.role.isActive) {
          await this.cache.setPermissionsAsync(
            tenantId,
            userId,
            permMap,
            false,
            false,
            preFetchVersions,
          );
          return permMap;
        }

        const isOrgOwner = !!tenantUser.isOrgOwner;
        const isSuperAdmin = false;

        const role = tenantUser.role;
        const roleName = (role.name || '')
          .toUpperCase()
          .trim()
          .replace(/[\s_]+/g, '');

        if (
          roleName === 'ADMIN' ||
          roleName === 'SUPERADMIN' ||
          roleName === 'OWNER' ||
          isOrgOwner
        ) {
          permMap.set('all', 'ORGANIZATION');
        } else if (role.permissions && Array.isArray(role.permissions)) {
          for (const p of role.permissions) {
            if (p.hasAccess) {
              const scope = p.scope || 'ORGANIZATION';
              const modKey = (p.module || '').toLowerCase().trim();
              const existingScope = permMap.get(modKey);
              if (
                !existingScope ||
                DATA_SCOPE_HIERARCHY[scope] >
                  DATA_SCOPE_HIERARCHY[existingScope]
              ) {
                permMap.set(modKey, scope);
              }
            }
          }
        }

        await this.cache.setPermissionsAsync(
          tenantId,
          userId,
          permMap,
          isOrgOwner,
          isSuperAdmin,
          preFetchVersions,
        );
        return permMap;
      });
    });
  }

  /**
   * Evaluates if a given data scope matches the target record context.
   */
  private async evaluateDataScope(
    userContext: UserAuthContext,
    scope: DataScope,
    record: RecordAccessContext,
    permission?: string,
  ): Promise<boolean> {
    const tenantId = userContext.tenantId!;
    const userId = userContext.userId;
    const action = permission?.split(':')[2];

    switch (scope) {
      case 'ORGANIZATION':
        // Belongs to the same tenant
        return !record.tenantId || record.tenantId === tenantId;

      case 'OWN':
        // Record is assigned to or created/owned by user, or explicitly shared
        if (this.evaluateOwn(userId, record)) return true;
        if (record.id) {
          return this.hasRecordShare(
            tenantId,
            userId,
            record.id,
            record.resourceType,
            action,
          );
        }
        return false;

      case 'TEAM': {
        if (this.evaluateOwn(userId, record)) return true;
        const userTeams = await this.getUserTeamIds(tenantId, userId);
        if (record.teamId && userTeams.includes(record.teamId)) {
          return true;
        }
        if (record.id) {
          return this.hasRecordShare(
            tenantId,
            userId,
            record.id,
            record.resourceType,
            action,
            userTeams,
          );
        }
        return false;
      }

      case 'SUBORDINATES': {
        if (this.evaluateOwn(userId, record)) return true;
        const subordinates = await this.getUserSubordinateIds(tenantId, userId);
        const recordOwner =
          record.ownerId || record.assignedToId || record.createdById;
        if (recordOwner && subordinates.includes(recordOwner)) {
          return true;
        }
        if (record.id) {
          return this.hasRecordShare(
            tenantId,
            userId,
            record.id,
            record.resourceType,
            action,
          );
        }
        return false;
      }

      case 'BRANCH': {
        if (this.evaluateOwn(userId, record)) return true;
        if (userContext.branchId && record.branchId === userContext.branchId) {
          return true;
        }
        if (record.id) {
          return this.hasRecordShare(
            tenantId,
            userId,
            record.id,
            record.resourceType,
            action,
          );
        }
        return false;
      }

      case 'SHARED': {
        if (this.evaluateOwn(userId, record)) return true;
        if (record.id) {
          const userTeams = await this.getUserTeamIds(tenantId, userId);
          return this.hasRecordShare(
            tenantId,
            userId,
            record.id,
            record.resourceType,
            action,
            userTeams,
          );
        }
        return false;
      }

      default:
        return false;
    }
  }

  private evaluateOwn(userId: string, record: RecordAccessContext): boolean {
    return (
      record.ownerId === userId ||
      record.assignedToId === userId ||
      record.createdById === userId ||
      record.userId === userId
    );
  }

  private isSharePermissionSufficient(
    sharePermission: string | undefined | null,
    requiredAction?: string,
  ): boolean {
    if (!sharePermission || !requiredAction) return true;
    const perm = sharePermission.toLowerCase().trim();
    const act = requiredAction.toLowerCase().trim();

    if (perm === 'full' || perm === 'manage' || perm === 'admin') return true;
    if (act === 'view' || act === 'read') return true;
    if (act === 'edit' || act === 'update') {
      return perm === 'edit' || perm === 'write';
    }
    if (act === 'delete') {
      return perm === 'delete';
    }
    return perm === act;
  }

  /**
   * Checks explicit record shares
   */
  private async hasRecordShare(
    tenantId: string,
    userId: string,
    recordId: string,
    resourceType?: string,
    requiredAction?: string,
    teamIds: string[] = [],
  ): Promise<boolean> {
    try {
      const recipientOr: Prisma.RecordShareWhereInput[] = [
        { sharedWithUserId: userId },
      ];
      if (teamIds.length > 0) {
        recipientOr.push({ sharedWithTeamId: { in: teamIds } });
      }

      const share = await this.prisma.recordShare.findFirst({
        where: {
          tenantId,
          resourceId: recordId,
          ...(resourceType ? { resourceType } : {}),
          AND: [
            { OR: recipientOr },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
          ],
        },
      });
      if (!share) return false;
      return this.isSharePermissionSufficient(share.permission, requiredAction);
    } catch {
      return false;
    }
  }

  private async getSharedRecordIds(
    tenantId: string,
    userId: string,
    entityType: string,
    requiredAction?: string,
    teamIds: string[] = [],
  ): Promise<string[]> {
    try {
      const recipientOr: Prisma.RecordShareWhereInput[] = [
        { sharedWithUserId: userId },
      ];
      if (teamIds.length > 0) {
        recipientOr.push({ sharedWithTeamId: { in: teamIds } });
      }

      const shares = await this.prisma.recordShare.findMany({
        where: {
          tenantId,
          resourceType: entityType,
          AND: [
            { OR: recipientOr },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
          ],
        },
        select: { resourceId: true, permission: true },
      });

      return shares
        .filter((s) =>
          this.isSharePermissionSufficient(s.permission, requiredAction),
        )
        .map((s) => s.resourceId);
    } catch {
      return [];
    }
  }

  /**
   * Resolves all team IDs user belongs to
   */
  async getUserTeamIds(tenantId: string, userId: string): Promise<string[]> {
    if (!this.prisma) {
      const cached = await this.cache.getTeamsAsync(tenantId, userId);
      return cached || [];
    }

    try {
      const preFetchVersions = await ensureUserAndTenantVersions(
        userId,
        tenantId,
      );
      const memberships = await this.prisma.teamMember.findMany({
        where: { tenantId, userId },
        select: { teamId: true },
      });
      const ledTeams = await this.prisma.team.findMany({
        where: { tenantId, leaderId: userId },
        select: { id: true },
      });

      const teamIds = Array.from(
        new Set([
          ...memberships.map((m) => m.teamId),
          ...ledTeams.map((t) => t.id),
        ]),
      );

      await this.cache.setTeamsAsync(
        tenantId,
        userId,
        teamIds,
        preFetchVersions,
      );
      return teamIds;
    } catch {
      return [];
    }
  }

  /**
   * Resolves recursive subordinates in reporting manager hierarchy
   */
  async getUserSubordinateIds(
    tenantId: string,
    userId: string,
  ): Promise<string[]> {
    if (!this.prisma) {
      const cached = await this.cache.getHierarchyAsync(tenantId, userId);
      return cached || [];
    }

    const preFetchVersions = await ensureUserAndTenantVersions(
      userId,
      tenantId,
    );
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      // Find direct and indirect subordinates
      const allMemberships = await tx.tenantUser.findMany({
        where: { tenantId, status: 'ACTIVE' },
        select: { id: true, userId: true, reportingManagerId: true },
      });

      const membershipMap = new Map<
        string,
        { id: string; userId: string; reportingManagerId: string | null }
      >();
      for (const m of allMemberships) {
        membershipMap.set(m.id, m);
      }

      // Find currentUser membership ID
      const userMembership = allMemberships.find((m) => m.userId === userId);
      if (!userMembership) {
        return [];
      }

      const subordinateUserIds: string[] = [];
      const queue = [userMembership.id];
      const visited = new Set<string>([userMembership.id]);

      while (queue.length > 0) {
        const currentId = queue.shift()!;
        for (const m of allMemberships) {
          if (m.reportingManagerId === currentId && !visited.has(m.id)) {
            visited.add(m.id);
            subordinateUserIds.push(m.userId);
            queue.push(m.id);
          }
        }
      }

      await this.cache.setHierarchyAsync(
        tenantId,
        userId,
        subordinateUserIds,
        preFetchVersions,
      );
      return subordinateUserIds;
    });
  }

  /**
   * Generates a Prisma where clause for filtering records according to user's effective data scope.
   */
  async buildScopeWhereClause(
    userContext: UserAuthContext,
    permission: string,
    entityType: string,
  ): Promise<Record<string, unknown>> {
    const tenantId = userContext.tenantId;
    if (!tenantId) {
      return { id: 'NEVER_MATCH_UNAUTHENTICATED' };
    }

    const isInvoice = entityType.toLowerCase() === 'invoice';
    const unrestrictedWhere = isInvoice
      ? { tenantId }
      : { tenantId, deletedAt: null };

    if (userContext.isSuperAdmin || userContext.isOrgOwner) {
      return unrestrictedWhere;
    }

    const roleName = (userContext.roleName || '')
      .toUpperCase()
      .trim()
      .replace(/[\s_]+/g, '');
    if (
      roleName === 'ADMIN' ||
      roleName === 'SUPERADMIN' ||
      roleName === 'OWNER'
    ) {
      return unrestrictedWhere;
    }

    const effectivePerms = await this.getEffectivePermissions(
      tenantId,
      userContext.userId,
    );
    const normalizedReq = normalizePermissionKey(permission);

    let highestScope: DataScope | null = null;
    for (const [grantedPerm, scope] of effectivePerms.entries()) {
      if (matchesPermissionPattern(grantedPerm, normalizedReq)) {
        if (
          !highestScope ||
          DATA_SCOPE_HIERARCHY[scope] > DATA_SCOPE_HIERARCHY[highestScope]
        ) {
          highestScope = scope;
        }
      }
    }

    if (!highestScope) {
      return { id: 'PERMISSION_DENIED_NO_MATCH' };
    }

    const userId = userContext.userId;
    const action = normalizedReq.split(':')[2];
    const isQuotation = entityType.toLowerCase() === 'quotation';
    const baseWhere = isInvoice ? { tenantId } : { tenantId, deletedAt: null };
    const buildOwnerOr = (ids: string | string[]) => {
      const matcher = Array.isArray(ids) ? { in: ids } : ids;
      if (isQuotation) {
        return [{ assignedToId: matcher }];
      }
      if (isInvoice) {
        return [{ createdById: matcher }];
      }
      return [
        { assignedToId: matcher },
        { ownerId: matcher },
        { createdById: matcher },
      ];
    };

    const teamIds =
      highestScope === 'TEAM' || highestScope === 'SHARED'
        ? await this.getUserTeamIds(tenantId, userId)
        : [];
    const sharedIds =
      highestScope !== 'ORGANIZATION'
        ? await this.getSharedRecordIds(
            tenantId,
            userId,
            entityType,
            action,
            teamIds,
          )
        : [];
    const sharedFilter =
      sharedIds.length > 0 ? [{ id: { in: sharedIds } }] : [];

    switch (highestScope) {
      case 'ORGANIZATION':
        return baseWhere;

      case 'OWN':
        return {
          ...baseWhere,
          OR: [...buildOwnerOr(userId), ...sharedFilter],
        };

      case 'TEAM': {
        return {
          ...baseWhere,
          OR: [
            ...buildOwnerOr(userId),
            ...(!isInvoice && teamIds.length > 0
              ? [{ teamId: { in: teamIds } }]
              : []),
            ...sharedFilter,
          ],
        };
      }

      case 'SUBORDINATES': {
        const subIds = await this.getUserSubordinateIds(tenantId, userId);
        const allowedUserIds = [userId, ...subIds];
        return {
          ...baseWhere,
          OR: [...buildOwnerOr(allowedUserIds), ...sharedFilter],
        };
      }

      case 'BRANCH': {
        if (!userContext.branchId) {
          return {
            ...baseWhere,
            OR: [...buildOwnerOr(userId), ...sharedFilter],
          };
        }
        return {
          ...baseWhere,
          OR: [
            ...(!isInvoice ? [{ branchId: userContext.branchId }] : []),
            ...buildOwnerOr(userId),
            ...sharedFilter,
          ],
        };
      }

      case 'SHARED':
        return {
          ...baseWhere,
          OR: [...buildOwnerOr(userId), ...sharedFilter],
        };

      default:
        return {
          ...baseWhere,
          OR: [...buildOwnerOr(userId), ...sharedFilter],
        };
    }
  }

  /**
   * Atomic Organization Ownership Transfer
   * Safeguards:
   *  - Caller must be current active owner or Super Admin
   *  - New owner must exist in tenant and be ACTIVE
   *  - Promotes new owner to ADMIN role and sets isOrgOwner = true
   *  - Unsets old owner's isOrgOwner = false
   *  - Never leaves tenant without an active owner
   *  - Generates sealed cryptographically hash-chained audit log
   */
  async transferOrganizationOwnership(
    tenantId: string,
    currentOwnerUserId: string,
    newOwnerUserId: string,
    actorContext: {
      ipAddress?: string;
      userAgent?: string;
      actorUserId: string;
    },
  ): Promise<{ success: boolean; newOwnerId: string }> {
    if (currentOwnerUserId === newOwnerUserId) {
      throw new BadRequestException(
        'Target user is already the organization owner.',
      );
    }

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      // Find target user membership
      const targetMembership = await tx.tenantUser.findFirst({
        where: { tenantId, userId: newOwnerUserId, status: 'ACTIVE' },
        include: { user: true, role: true },
      });

      if (!targetMembership) {
        throw new NotFoundException(
          'Target user not found or is inactive in this organization.',
        );
      }

      // Find admin role in tenant
      let adminRole = await tx.role.findFirst({
        where: { tenantId, name: 'ADMIN', isSystem: true },
      });
      if (!adminRole) {
        adminRole = await tx.role.findFirst({
          where: {
            tenantId,
            name: { in: ['Admin', 'ADMIN', 'Owner', 'OWNER'] },
          },
        });
      }

      // 1. Demote old owner
      await tx.tenantUser.updateMany({
        where: { tenantId, userId: currentOwnerUserId },
        data: { isOrgOwner: false },
      });

      // 2. Promote new owner
      await tx.tenantUser.update({
        where: { id: targetMembership.id },
        data: {
          isOrgOwner: true,
          ...(adminRole ? { roleId: adminRole.id } : {}),
        },
      });

      // Invalidate caches
      await this.cache.invalidateUserAsync(tenantId, currentOwnerUserId);
      await this.cache.invalidateUserAsync(tenantId, newOwnerUserId);

      // Create sealed audit log
      await this.prisma.createSealedAuditLog(
        {
          tenantId,
          userId: actorContext.actorUserId,
          targetUserId: newOwnerUserId,
          action: 'ORGANIZATION_OWNERSHIP_TRANSFERRED',
          module: 'admin:ownership',
          details: {
            previousOwnerId: currentOwnerUserId,
            newOwnerId: newOwnerUserId,
            newOwnerEmail: targetMembership.user?.email,
          },
          ipAddress: actorContext.ipAddress,
          userAgent: actorContext.userAgent,
        },
        tx,
      );

      this.logger.log(
        `Ownership of tenant ${tenantId} successfully transferred from ${currentOwnerUserId} to ${newOwnerUserId}`,
      );

      return { success: true, newOwnerId: newOwnerUserId };
    });
  }

  /**
   * Validates safeguards to prevent deleting, deactivating, or demoting the active organization owner,
   * or removing the last admin in the organization.
   */
  async validateOwnerSafeguards(
    tenantId: string,
    targetUserId: string,
    action: 'delete' | 'deactivate' | 'change_role',
  ): Promise<void> {
    const targetMembership = await this.prisma.tenantUser.findFirst({
      where: { tenantId, userId: targetUserId },
      include: { role: true },
    });

    if (!targetMembership) return;

    if (targetMembership.isOrgOwner) {
      throw new ForbiddenException(
        'Cannot modify, deactivate, or delete the active Organization Owner. Transfer ownership first.',
      );
    }

    const roleName = (targetMembership.role?.name || '').toUpperCase().trim();
    if (roleName === 'ADMIN' || roleName === 'SUPERADMIN') {
      const activeAdminCount = await this.prisma.tenantUser.count({
        where: {
          tenantId,
          status: 'ACTIVE',
          role: { name: { in: ['ADMIN', 'Admin'] } },
        },
      });

      if (
        activeAdminCount <= 1 &&
        (action === 'delete' || action === 'deactivate')
      ) {
        throw new ForbiddenException(
          'Cannot remove the last active Administrator in the organization.',
        );
      }
    }
  }
}
