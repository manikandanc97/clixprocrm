import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * @file activities/services/tasks.history.service.ts
 * Audit log history and actor resolution for Tasks.
 */
@Injectable()
export class TasksHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async getTaskHistory(tenantId: string, taskId: string) {
    const logs = await this.prisma.auditLog.findMany({
      where: {
        tenantId,
        module: 'TASKS',
        details: { path: ['taskId'], equals: taskId },
        action: {
          in: [
            'TASK_CREATED',
            'TASK_ASSIGNED',
            'TASK_REASSIGNED',
            'TASK_UNASSIGNED',
          ],
        },
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const asStringField = (
      details: unknown,
      key: string,
    ): string | undefined => {
      if (
        typeof details === 'object' &&
        details !== null &&
        !Array.isArray(details)
      ) {
        const val = (details as Record<string, unknown>)[key];
        return typeof val === 'string' && val.length > 0 ? val : undefined;
      }
      return undefined;
    };

    const userIds = new Set<string>();
    logs.forEach((log) => {
      const assignedToId = asStringField(log.details, 'assignedToId');
      const previousAssigneeId = asStringField(
        log.details,
        'previousAssigneeId',
      );
      if (assignedToId) userIds.add(assignedToId);
      if (previousAssigneeId) userIds.add(previousAssigneeId);
    });

    const users = await this.prisma.user.findMany({
      where: { id: { in: Array.from(userIds) } },
      select: { id: true, name: true },
    });
    const userMap = new Map(users.map((u) => [u.id, u.name]));

    return logs.map((log) => {
      const assignedToId = asStringField(log.details, 'assignedToId');
      const previousAssigneeId = asStringField(
        log.details,
        'previousAssigneeId',
      );
      return {
        id: log.id,
        action: log.action,
        actor: log.user ? log.user.name : 'System',
        assignedTo: assignedToId ? (userMap.get(assignedToId) ?? null) : null,
        previousAssignee: previousAssigneeId
          ? (userMap.get(previousAssigneeId) ?? null)
          : null,
        createdAt: log.createdAt.toISOString(),
      };
    });
  }
}
