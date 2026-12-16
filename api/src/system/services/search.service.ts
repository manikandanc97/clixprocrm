import { ForbiddenException, Injectable } from '@nestjs/common';
import { UserAuthContext } from '../../auth/authorization/authorization-types';
import { AuthorizationService } from '../../auth/authorization/authorization.service';
import { EncryptionService } from '../../common/encryption/encryption.service';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly enc: EncryptionService,
    private readonly authorization: AuthorizationService,
  ) {}

  async globalSearch(
    tenantId: string,
    userContext: UserAuthContext,
    query: string,
  ) {
    if (!query || query.length < 2) {
      return [];
    }

    if (!this.authorization) {
      throw new ForbiddenException('Authorization service unavailable');
    }

    const [leadScope, customerScope, companyScope, dealScope, taskScope] =
      await Promise.all([
        this.authorization.buildScopeWhereClause(
          userContext,
          'crm:leads:view',
          'lead',
        ),
        this.authorization.buildScopeWhereClause(
          userContext,
          'crm:customers:view',
          'customer',
        ),
        this.authorization.buildScopeWhereClause(
          userContext,
          'crm:companies:view',
          'company',
        ),
        this.authorization.buildScopeWhereClause(
          userContext,
          'crm:deals:view',
          'deal',
        ),
        this.authorization.buildScopeWhereClause(
          userContext,
          'crm:tasks:view',
          'task',
        ),
      ]);

    const [leads, customers, companies, deals, tasks] = await Promise.all([
      // Leads
      this.prisma.withTenantContext({ tenantId }, (tx) =>
        tx.lead.findMany({
          where: leadScope,
          take: 20,
          select: { id: true, name: true, email: true, company: true },
        }),
      ),
      // Customers
      this.prisma.withTenantContext({ tenantId }, (tx) =>
        tx.customer.findMany({
          where: customerScope,
          take: 20,
          select: { id: true, name: true, email: true, company: true },
        }),
      ),
      // Companies
      this.prisma.withTenantContext({ tenantId }, (tx) =>
        tx.company.findMany({
          where: companyScope,
          take: 20,
          select: { id: true, name: true, email: true },
        }),
      ),
      // Deals
      this.prisma.withTenantContext({ tenantId }, (tx) =>
        tx.deal.findMany({
          where: {
            ...dealScope,
            AND: [{ name: { contains: query, mode: 'insensitive' } }],
          },
          take: 10,
          select: { id: true, name: true, value: true },
        }),
      ),
      // Tasks
      this.prisma.withTenantContext({ tenantId }, (tx) =>
        tx.task.findMany({
          where: {
            ...taskScope,
            AND: [{ title: { contains: query, mode: 'insensitive' } }],
          },
          take: 30,
          select: {
            id: true,
            title: true,
            priority: true,
            assignedToId: true,
            createdById: true,
          },
        }),
      ),
    ]);

    const lowerQ = query.toLowerCase();

    const decryptedLeads = leads
      .map((l) => {
        const name = this.enc.decrypt(l.name) || '';
        const email = this.enc.decrypt(l.email) || '';
        const company = this.enc.decrypt(l.company) || '';
        return { id: l.id, name, email, company };
      })
      .filter(
        (l) =>
          l.name.toLowerCase().includes(lowerQ) ||
          l.email.toLowerCase().includes(lowerQ) ||
          l.company.toLowerCase().includes(lowerQ),
      )
      .slice(0, 10);

    const decryptedCustomers = customers
      .map((c) => {
        const name = this.enc.decrypt(c.name) || '';
        const email = this.enc.decrypt(c.email) || '';
        const company = this.enc.decrypt(c.company) || '';
        return { id: c.id, name, email, company };
      })
      .filter(
        (c) =>
          c.name.toLowerCase().includes(lowerQ) ||
          c.email.toLowerCase().includes(lowerQ) ||
          c.company.toLowerCase().includes(lowerQ),
      )
      .slice(0, 10);

    const decryptedCompanies = companies
      .map((c) => {
        const name = this.enc.decrypt(c.name) || '';
        const email = this.enc.decrypt(c.email) || '';
        return { id: c.id, name, email };
      })
      .filter(
        (c) =>
          c.name.toLowerCase().includes(lowerQ) ||
          c.email.toLowerCase().includes(lowerQ),
      )
      .slice(0, 10);

    const results = [
      ...decryptedLeads.map((l) => ({
        id: l.id,
        title: l.name,
        subtitle: l.company || l.email || 'Lead',
        type: 'Lead',
        url: `/leads/${l.id}`,
      })),
      ...decryptedCustomers.map((c) => ({
        id: c.id,
        title: c.name,
        subtitle: c.company || c.email || 'Customer',
        type: 'Customer',
        url: `/customers/${c.id}`,
      })),
      ...decryptedCompanies.map((c) => ({
        id: c.id,
        title: c.name,
        subtitle: c.email || 'Company',
        type: 'Company',
        url: `/companies/${c.id}`,
      })),
      ...deals.map((d) => ({
        id: d.id,
        title: d.name,
        subtitle: `Value: ${String(d.value)}`,
        type: 'Deal',
        url: `/pipeline`,
      })),
      ...tasks.map((t) => ({
        id: t.id,
        title: t.title,
        subtitle: t.priority || 'Task',
        type: 'Task',
        url: `/tasks`,
      })),
    ];

    return results;
  }
}
