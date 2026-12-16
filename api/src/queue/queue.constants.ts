/**
 * Central Queue Constants for ClixProCRM BullMQ Infrastructure.
 *
 * All queue names must be defined here to avoid magic strings and ensure consistent
 * queue topology across producers and future worker processors.
 */

export const QUEUE_NAMES = {
  EMAIL: 'crm-email-queue',
  IMPORT: 'crm-import-queue',
  WEBHOOK: 'crm-webhook-queue',
  MEDIA: 'crm-media-queue',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Checks whether an injected BullMQ Queue is present and not in a disconnected/closed state.
 * Mocked Queue instances in unit tests (without `.client.status`) continue to return true.
 */
export function isBullQueueReady(queue?: {
  client?: { status?: string };
}): boolean {
  if (!queue) return false;
  const status = queue.client?.status;
  if (
    typeof status === 'string' &&
    status !== 'ready' &&
    status !== 'connecting' &&
    status !== 'connect'
  ) {
    return false;
  }
  return true;
}
