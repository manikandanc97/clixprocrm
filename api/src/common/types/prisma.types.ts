import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Standard Prisma interactive transaction client type.
 * Use this for helper functions and services that accept a transaction client
 * from `prisma.$transaction(...)`, `prisma.withTenantContext(...)`, or
 * `prisma.withCurrentTenantContext(...)`.
 */
export type PrismaTransactionClient = Prisma.TransactionClient;

/**
 * Union of a full PrismaClient (including PrismaService) and an active
 * Prisma.TransactionClient for helpers that can run either standalone or
 * inside an existing transaction.
 */
export type PrismaClientOrTx = PrismaClient | Prisma.TransactionClient;
