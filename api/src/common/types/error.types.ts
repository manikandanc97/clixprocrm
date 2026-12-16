import { Prisma } from '@prisma/client';

/**
 * Extracts a human-readable message from an unknown thrown value.
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    if (typeof error.message === 'string') {
      return error.message;
    }
  }
  if (typeof error === 'string') {
    return error;
  }
  return String(error);
}

/**
 * Extracts a stack trace string if the unknown value is an Error.
 */
export function getErrorStack(error: unknown): string | undefined {
  return error instanceof Error ? error.stack : undefined;
}

/**
 * Extracts a string `code` property (e.g. Prisma P2002, Node ENOENT) if present.
 */
export function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if (typeof error.code === 'string') {
      return error.code;
    }
  }
  return undefined;
}

/**
 * Extracts a numeric HTTP `status` or `statusCode` property if present.
 */
export function getErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const obj = error as { status?: unknown; statusCode?: unknown };
  if (typeof obj.status === 'number') {
    return obj.status;
  }
  if (typeof obj.statusCode === 'number') {
    return obj.statusCode;
  }
  return undefined;
}

/**
 * Type guard for PrismaClientKnownRequestError.
 */
export function isPrismaKnownRequestError(
  error: unknown,
): error is Prisma.PrismaClientKnownRequestError {
  return error instanceof Prisma.PrismaClientKnownRequestError;
}
