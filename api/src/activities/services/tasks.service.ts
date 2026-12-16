import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/supabase-guard-cache.util';
import { invalidateCacheKey } from '../../common/utils/cache.util';
import { invalidateDashboardCache } from '../../insights/services/dashboard.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateTaskDto } from '../dto/create-task.dto';
import { UpdateTaskDto } from '../dto/update-task.dto';

@Injectable()
export class TasksService {
  constructor(private readonly prisma: PrismaService) {}

  private extractRoleAccess(
    user: AuthenticatedUser | { id?: string; sub?: string; role?: unknown },
  ) {
    const userId = user.id || user.sub || '';
    const roleObj =
      typeof user.role === 'object' && user.role !== null
        ? (user.role as { name?: unknown; isSystem?: unknown })
        : null;
    const rawRole = roleObj
      ? typeof roleObj.name === 'string'
        ? roleObj.name
        : ''
      : typeof user.role === 'string'
        ? user.role
        : '';
    const roleName = rawRole.toUpperCase().replace(/[\s_]+/g, '');
    const isSuperAdminOrAdmin =
      roleName === 'SUPERADMIN' ||
      roleName === 'ADMIN' ||
      roleName === 'OWNER' ||
      Boolean(roleObj?.isSystem);
    return {
      userId,
      isSuperAdminOrAdmin,
      hasFullAccess: isSuperAdminOrAdmin || roleName === 'MANAGER',
    };
  }

  async createTask(tenantId: string, userId: string, data: CreateTaskDto) {
    const createdTask = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        if (data.assignedToId) {
          const isValidAssignee = await tx.tenantUser.findFirst({
            where: { userId: data.assignedToId, tenantId, status: 'ACTIVE' },
          });
          if (!isValidAssignee) {
            throw new HttpException(
              {
                success: false,
                message:
                  'Invalid assignment: User does not belong to this workspace or is inactive.',
              },
              HttpStatus.BAD_REQUEST,
            );
          }
        }

        const task = await tx.task.create({
          data: {
            tenantId,
            title: data.title,
            description: data.description || null,
            dueDate: new Date(data.dueDate),
            assignedToId: data.assignedToId,
            createdById: userId,
            priority: data.priority || 'MEDIUM',
            status: data.status || 'PENDING',
            visibility: data.visibility || 'PRIVATE',
            reminderDate: data.reminderDate
              ? new Date(data.reminderDate)
              : null,
            relatedLeadId: data.relatedLeadId || null,
            relatedCustomerId: data.relatedCustomerId || null,
            relatedMeetingId: data.relatedMeetingId || null,
            relatedQuotationId: data.relatedQuotationId || null,
            relatedDealId: data.relatedDealId || null,
            tags: data.tags || [],
            checklist: data.checklist ? data.checklist : [],
            attachments: data.attachments ? data.attachments : [],
            completedAt: data.status === 'COMPLETED' ? new Date() : null,
          },
          include: {
            assignedTo: { select: { id: true, name: true, email: true } },
            createdBy: { select: { id: true, name: true, email: true } },
            relatedLead: { select: { id: true, name: true, company: true } },
            relatedCustomer: {
              select: { id: true, name: true, company: true },
            },
          },
        });

        // 1. Audit Log
        await tx.auditLog.create({
          data: {
            tenantId,
            userId,
            action: 'TASK_CREATED',
            module: 'TASKS',
            details: {
              taskId: task.id,
              title: task.title,
              assignedToId: task.assignedToId,
              priority: task.priority,
            },
          },
        });

        // 2. Timeline Event if linked to lead
        if (task.relatedLeadId) {
          await tx.timelineEvent.create({
            data: {
              tenantId,
              leadId: task.relatedLeadId,
              userId,
              action: 'Task Created',
              description: `Task "${task.title}" created and assigned.`,
            },
          });
        }

        // 3. Notification to assignee
        if (task.assignedToId && task.assignedToId !== userId) {
          await tx.notification.create({
            data: {
              tenantId,
              userId: task.assignedToId,
              title: 'Task Assigned',
              message: `You have been assigned to task "${task.title}".`,
              type: 'TASK_ASSIGNED',
            },
          });
        }

        return task;
      },
    );

    const affectedUserIds = [createdTask.assignedToId, userId].filter(
      Boolean,
    ) as string[];
    await invalidateDashboardCache(tenantId, affectedUserIds);

    if (createdTask.assignedToId && createdTask.assignedToId !== userId) {
      await invalidateCacheKey(
        `notifications:unread:${tenantId}:${createdTask.assignedToId}`,
      );
    }

    return createdTask;
  }

  async updateTask(
    tenantId: string,
    user: AuthenticatedUser | { id?: string; sub?: string; role?: unknown },
    id: string,
    data: UpdateTaskDto,
  ) {
    const { userId, hasFullAccess: hasFullEditAccess } =
      this.extractRoleAccess(user);

    const affectedUserIds: string[] = [userId];
    let reassignNotifUserId = null as string | null;
    let statusNotifUserId = null as string | null;

    const updatedTask = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        const existing = await tx.task.findUnique({
          where: { id, tenantId },
        });

        if (!existing || existing.deletedAt) {
          throw new HttpException(
            { success: false, message: 'Task not found' },
            HttpStatus.NOT_FOUND,
          );
        }

        const isOwner = existing.assignedToId === userId;

        if (!hasFullEditAccess && !isOwner) {
          throw new HttpException(
            {
              success: false,
              message:
                'Forbidden: You do not have permission to edit this task.',
            },
            HttpStatus.FORBIDDEN,
          );
        }

        if (!hasFullEditAccess && isOwner) {
          if (
            data.assignedToId !== undefined &&
            data.assignedToId !== existing.assignedToId
          ) {
            throw new HttpException(
              {
                success: false,
                message:
                  'Forbidden: You do not have permission to reassign this task.',
              },
              HttpStatus.FORBIDDEN,
            );
          }
        }

        if (data.assignedToId && data.assignedToId !== existing.assignedToId) {
          const isValidAssignee = await tx.tenantUser.findFirst({
            where: { userId: data.assignedToId, tenantId, status: 'ACTIVE' },
          });
          if (!isValidAssignee) {
            throw new HttpException(
              {
                success: false,
                message:
                  'Invalid assignment: User does not belong to this workspace or is inactive.',
              },
              HttpStatus.BAD_REQUEST,
            );
          }
          affectedUserIds.push(data.assignedToId);
        }

        if (existing.assignedToId) {
          affectedUserIds.push(existing.assignedToId);
        }

        const targetStatus = data.status || existing.status;
        const isCompleting =
          targetStatus === 'COMPLETED' && existing.status !== 'COMPLETED';
        const isReopening =
          targetStatus !== 'COMPLETED' && existing.status === 'COMPLETED';

        let completedAtValue = existing.completedAt;
        if (isCompleting) {
          completedAtValue = new Date();
        } else if (isReopening) {
          completedAtValue = null;
        }

        const updatedTask = await tx.task.update({
          where: { id, tenantId },
          data: {
            ...(data.title !== undefined && { title: data.title }),
            ...(data.description !== undefined && {
              description: data.description,
            }),
            ...(data.dueDate !== undefined && {
              dueDate: data.dueDate ? new Date(data.dueDate) : null,
            }),
            ...(data.assignedToId !== undefined && {
              assignedToId: data.assignedToId,
            }),
            ...(data.priority !== undefined && { priority: data.priority }),
            status: targetStatus,
            ...(data.visibility !== undefined && {
              visibility: data.visibility,
            }),
            ...(data.reminderDate !== undefined && {
              reminderDate: data.reminderDate
                ? new Date(data.reminderDate)
                : null,
            }),
            ...(data.relatedLeadId !== undefined && {
              relatedLeadId: data.relatedLeadId,
            }),
            ...(data.relatedCustomerId !== undefined && {
              relatedCustomerId: data.relatedCustomerId,
            }),
            ...(data.relatedMeetingId !== undefined && {
              relatedMeetingId: data.relatedMeetingId,
            }),
            ...(data.relatedQuotationId !== undefined && {
              relatedQuotationId: data.relatedQuotationId,
            }),
            ...(data.relatedDealId !== undefined && {
              relatedDealId: data.relatedDealId,
            }),
            ...(data.tags !== undefined && { tags: data.tags }),
            ...(data.checklist !== undefined && { checklist: data.checklist }),
            ...(data.attachments !== undefined && {
              attachments: data.attachments,
            }),
            completedAt: completedAtValue,
          },
          include: {
            assignedTo: { select: { id: true, name: true, email: true } },
            createdBy: { select: { id: true, name: true, email: true } },
            relatedLead: { select: { id: true, name: true, company: true } },
            relatedCustomer: {
              select: { id: true, name: true, company: true },
            },
          },
        });

        // Assignment Audit Log
        if (
          data.assignedToId !== undefined &&
          data.assignedToId !== existing.assignedToId
        ) {
          let action = 'TASK_ASSIGNED';
          if (data.assignedToId === null) {
            action = 'TASK_UNASSIGNED';
          } else if (existing.assignedToId) {
            action = 'TASK_REASSIGNED';
          }

          await tx.auditLog.create({
            data: {
              tenantId,
              userId,
              action,
              module: 'TASKS',
              details: {
                taskId: updatedTask.id,
                previousAssigneeId: existing.assignedToId,
                assignedToId: data.assignedToId,
              },
            },
          });
        }

        if (updatedTask.createdById)
          affectedUserIds.push(updatedTask.createdById);

        // Audit Log
        await tx.auditLog.create({
          data: {
            tenantId,
            userId,
            action: 'TASK_UPDATED',
            module: 'TASKS',
            details: {
              taskId: id,
              changes: { ...data },
              previousStatus: existing.status,
              newStatus: targetStatus,
            },
          },
        });

        // Lead Timeline Event if linked
        if (existing.relatedLeadId) {
          if (isCompleting) {
            await tx.timelineEvent.create({
              data: {
                tenantId,
                leadId: existing.relatedLeadId,
                userId,
                action: 'Task Completed',
                description: `Task "${existing.title}" was marked as completed.`,
              },
            });
          } else if (isReopening) {
            await tx.timelineEvent.create({
              data: {
                tenantId,
                leadId: existing.relatedLeadId,
                userId,
                action: 'Task Reopened',
                description: `Task "${existing.title}" was reopened.`,
              },
            });
          } else {
            await tx.timelineEvent.create({
              data: {
                tenantId,
                leadId: existing.relatedLeadId,
                userId,
                action: 'Task Updated',
                description: `Task "${existing.title}" was updated.`,
              },
            });
          }
        }

        // Assignee Notification if changed
        if (
          data.assignedToId &&
          data.assignedToId !== existing.assignedToId &&
          data.assignedToId !== userId
        ) {
          await tx.notification.create({
            data: {
              tenantId,
              userId: data.assignedToId,
              title: 'Task Reassigned',
              message: `Task "${updatedTask.title}" has been reassigned to you.`,
              type: 'TASK_ASSIGNED',
            },
          });
          reassignNotifUserId = data.assignedToId;
        }

        // Status change notification
        if (
          targetStatus !== existing.status &&
          updatedTask.createdById &&
          updatedTask.createdById !== userId
        ) {
          await tx.notification.create({
            data: {
              tenantId,
              userId: updatedTask.createdById,
              title: `Task ${targetStatus}`,
              message: `Task "${updatedTask.title}" status changed to ${targetStatus}.`,
              type: 'TASK_UPDATED',
            },
          });
          statusNotifUserId = updatedTask.createdById;
        }

        return updatedTask;
      },
    );

    await invalidateDashboardCache(tenantId, affectedUserIds);

    if (reassignNotifUserId) {
      await invalidateCacheKey(
        `notifications:unread:${tenantId}:${reassignNotifUserId}`,
      );
    }
    if (statusNotifUserId) {
      await invalidateCacheKey(
        `notifications:unread:${tenantId}:${statusNotifUserId}`,
      );
    }

    return updatedTask;
  }

  async deleteTask(
    tenantId: string,
    user: AuthenticatedUser | { id?: string; sub?: string; role?: unknown },
    id: string,
  ) {
    const { userId, hasFullAccess: hasDeleteAccess } =
      this.extractRoleAccess(user);

    if (!hasDeleteAccess) {
      throw new HttpException(
        {
          success: false,
          message: 'Forbidden: You do not have permission to delete tasks.',
        },
        HttpStatus.FORBIDDEN,
      );
    }

    const affectedUserIds: string[] = [userId];

    const deletedTask = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        const task = await tx.task.findUnique({
          where: { id, tenantId },
        });

        if (!task) {
          throw new HttpException(
            { success: false, message: 'Task not found' },
            HttpStatus.NOT_FOUND,
          );
        }

        if (task.assignedToId) affectedUserIds.push(task.assignedToId);

        const deleted = await tx.task.update({
          where: { id, tenantId },
          data: { deletedAt: new Date() },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            userId,
            action: 'TASK_DELETED',
            module: 'TASKS',
            details: { taskId: id, title: deleted.title },
          },
        });

        if (deleted.relatedLeadId) {
          await tx.timelineEvent.create({
            data: {
              tenantId,
              leadId: deleted.relatedLeadId,
              userId,
              action: 'Task Deleted',
              description: `Task "${deleted.title}" was deleted.`,
            },
          });
        }

        return deleted;
      },
    );

    await invalidateDashboardCache(tenantId, affectedUserIds);
    return deletedTask;
  }

  async addTimelineEvent(
    tenantId: string,
    user: AuthenticatedUser,
    id: string,
    body: {
      action: string;
      description?: string;
      metadata?: Record<string, unknown>;
    },
  ) {
    const userId = user.id || user.sub || '';

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const task = await tx.task.findUnique({
        where: { id, tenantId },
      });

      if (!task) {
        throw new HttpException('Task not found', HttpStatus.NOT_FOUND);
      }

      const event = await tx.timelineEvent.create({
        data: {
          tenantId,
          taskId: id,
          userId,
          action: body.action,
          description: body.description || '',
          metadata: (body.metadata || {}) as Prisma.InputJsonValue,
        },
      });

      if (body.action === 'BLOCKER_REPORTED') {
        await tx.task.update({
          where: { id, tenantId },
          data: { status: 'BLOCKED' },
        });
      }

      return event;
    });
  }

  async updateProgress(
    tenantId: string,
    user: AuthenticatedUser,
    id: string,
    progress: number,
  ) {
    const userId = user.id || user.sub || '';

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const task = await tx.task.findUnique({
        where: { id, tenantId },
      });

      if (!task) {
        throw new HttpException('Task not found', HttpStatus.NOT_FOUND);
      }

      const updatedTask = await tx.task.update({
        where: { id, tenantId },
        data: { progress },
      });

      await tx.timelineEvent.create({
        data: {
          tenantId,
          taskId: id,
          userId,
          action: 'PROGRESS_UPDATED',
          description: `Updated progress to ${progress}%`,
          metadata: { previousProgress: task.progress, newProgress: progress },
        },
      });

      return updatedTask;
    });
  }

  async completeTask(
    tenantId: string,
    user: AuthenticatedUser,
    id: string,
    note?: string,
  ) {
    const userId = user.id || user.sub || '';

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const task = await tx.task.findUnique({
        where: { id, tenantId },
      });

      if (!task) {
        throw new HttpException('Task not found', HttpStatus.NOT_FOUND);
      }

      if (task.status === 'COMPLETED') {
        throw new HttpException(
          'Task is already completed',
          HttpStatus.BAD_REQUEST,
        );
      }

      const updatedTask = await tx.task.update({
        where: { id, tenantId },
        data: {
          status: 'COMPLETED',
          progress: 100,
          completedAt: new Date(),
          completedById: userId,
        },
      });

      await tx.timelineEvent.create({
        data: {
          tenantId,
          taskId: id,
          userId,
          action: 'TASK_COMPLETED',
          description: note || 'Task was marked as completed',
          metadata: { note },
        },
      });

      return updatedTask;
    });
  }

  async resolveBlocker(tenantId: string, user: AuthenticatedUser, id: string) {
    const userId = user.id || user.sub || '';

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const task = await tx.task.findUnique({
        where: { id, tenantId },
      });

      if (!task) {
        throw new HttpException('Task not found', HttpStatus.NOT_FOUND);
      }

      if (task.status !== 'BLOCKED') {
        throw new HttpException('Task is not blocked', HttpStatus.BAD_REQUEST);
      }

      const updatedTask = await tx.task.update({
        where: { id, tenantId },
        data: {
          status: 'IN_PROGRESS',
        },
      });

      await tx.timelineEvent.create({
        data: {
          tenantId,
          taskId: id,
          userId,
          action: 'BLOCKER_RESOLVED',
          description: 'Blocker was resolved',
        },
      });

      return updatedTask;
    });
  }
}
