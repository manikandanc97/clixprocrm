import { classifyPrismaQuery } from '../../prisma/prisma.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DEFAULT_TENANT_CRM_MODULES,
  PlatformModulesService,
} from '../../super-admin/services/platform-modules.service';

describe('Dashboard runtime regressions', () => {
  it('keeps initialized tenant navigation read-only and single-query', async () => {
    const modules = DEFAULT_TENANT_CRM_MODULES.map((module, index) => ({
      id: `module-${index}`,
      key: module.key!,
      label: module.label,
      route: module.route,
      group: module.group || 'Core',
      permission: module.permission || null,
      isEnabled: true,
      isVisible: true,
    }));
    const findMany = jest.fn().mockResolvedValue(modules);
    const count = jest.fn();
    const createMany = jest.fn();
    const updateMany = jest.fn();
    const prisma = {
      platformModule: {
        findMany,
        count,
        createMany,
        updateMany,
      },
    } as unknown as PrismaService;

    const result = await new PlatformModulesService(prisma).getNavigationMenu({
      role: 'ADMIN',
    });

    expect(result).toHaveLength(DEFAULT_TENANT_CRM_MODULES.length);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(count).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('distinguishes transaction overhead from application SQL diagnostics', () => {
    expect(classifyPrismaQuery('BEGIN')).toBe('transaction');
    expect(classifyPrismaQuery('  COMMIT  ')).toBe('transaction');
    expect(classifyPrismaQuery('ROLLBACK')).toBe('transaction');
    expect(classifyPrismaQuery('SELECT * FROM "Lead"')).toBe('application');
    expect(classifyPrismaQuery('UPDATE "UserSession" SET')).toBe('application');
  });
});
