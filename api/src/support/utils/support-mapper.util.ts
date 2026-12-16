import {
  Prisma,
  SupportTicketPriority,
  SupportTicketStatus,
} from '@prisma/client';
import { SupportTicketRecord } from '../interfaces/support.interface';

export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) return '';
  let raw: string;
  if (typeof str === 'string') {
    raw = str;
  } else if (
    typeof str === 'number' ||
    typeof str === 'boolean' ||
    typeof str === 'bigint'
  ) {
    raw = String(str);
  } else if (typeof str === 'object') {
    raw = JSON.stringify(str);
  } else {
    raw = '';
  }
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function mapPriorityToEnum(priority: string): SupportTicketPriority {
  const norm = String(priority || '').toUpperCase();
  if (norm === 'CRITICAL') return SupportTicketPriority.CRITICAL;
  if (norm === 'HIGH') return SupportTicketPriority.HIGH;
  if (norm === 'LOW') return SupportTicketPriority.LOW;
  return SupportTicketPriority.MEDIUM;
}

export function mapEnumToPriority(
  priority: SupportTicketPriority,
): 'Low' | 'Medium' | 'High' | 'Critical' {
  switch (priority) {
    case SupportTicketPriority.CRITICAL:
      return 'Critical';
    case SupportTicketPriority.HIGH:
      return 'High';
    case SupportTicketPriority.LOW:
      return 'Low';
    default:
      return 'Medium';
  }
}

export function extractRoleString(roleInput: unknown): string {
  if (!roleInput) return '';
  if (typeof roleInput === 'string') return roleInput;
  if (typeof roleInput === 'object') {
    const obj = roleInput as {
      name?: unknown;
      role?: unknown;
      title?: unknown;
    };
    if (typeof obj.name === 'string') return obj.name;
    if (typeof obj.role === 'string') return obj.role;
    if (typeof obj.title === 'string') return obj.title;
    return '';
  }
  return typeof roleInput === 'number' || typeof roleInput === 'boolean'
    ? String(roleInput)
    : '';
}

export interface SupportTicketMessageInput {
  id: string;
  message: string;
  createdAt: Date | string;
  isStaff: boolean;
  isInternal?: boolean;
  sender?: { name?: string | null; email?: string | null } | null;
}

export interface SupportTicketAttachmentInput {
  fileName: string;
  fileSize: number;
  fileType: string;
  fileUrl: string;
}

export interface SupportTicketInput {
  id: string;
  ticketNumber: string;
  createdById?: string | null;
  createdBy?: {
    id?: string;
    email?: string | null;
    name?: string | null;
  } | null;
  tenantId?: string;
  subject: string;
  category: string;
  priority: SupportTicketPriority;
  status: SupportTicketStatus;
  description: string;
  diagnostics?: Prisma.JsonValue | Record<string, unknown> | null;
  estimatedResponseTime?: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  messages?: SupportTicketMessageInput[];
  attachments?: SupportTicketAttachmentInput[];
}

export function formatTicketOutput(
  ticket: SupportTicketInput,
  includeInternal = false,
): SupportTicketRecord {
  const replies = (ticket.messages || [])
    .filter((m) => includeInternal || !m.isInternal)
    .map((m) => ({
      id: m.id,
      author:
        m.sender?.name ||
        m.sender?.email ||
        (m.isStaff ? 'ClixPro Support Staff' : 'Customer'),
      authorRole: m.isStaff
        ? ('Support Engineer' as const)
        : ('Client' as const),
      message: m.message,
      createdAt:
        m.createdAt instanceof Date
          ? m.createdAt.toISOString()
          : String(m.createdAt),
      isStaff: m.isStaff,
      isInternal: m.isInternal || false,
    }));

  const attachments = (ticket.attachments || []).map((a) => ({
    filename: a.fileName,
    size: a.fileSize,
    contentType: a.fileType,
    url: a.fileUrl,
  }));

  return {
    id: ticket.id,
    ticketId: ticket.ticketNumber,
    userId: ticket.createdById || ticket.createdBy?.id || 'anonymous',
    userEmail: ticket.createdBy?.email || 'support@clixprocrm.com',
    userName: ticket.createdBy?.name || 'Workspace Member',
    tenantId: ticket.tenantId,
    subject: ticket.subject,
    category: ticket.category,
    priority: mapEnumToPriority(ticket.priority),
    status: ticket.status,
    description: ticket.description,
    diagnostics: ticket.diagnostics,
    attachments,
    estimatedResponseTime: ticket.estimatedResponseTime || 'Within 24 Hours',
    createdAt:
      ticket.createdAt instanceof Date
        ? ticket.createdAt.toISOString()
        : String(ticket.createdAt),
    updatedAt:
      ticket.updatedAt instanceof Date
        ? ticket.updatedAt.toISOString()
        : String(ticket.updatedAt),
    replies,
  };
}
