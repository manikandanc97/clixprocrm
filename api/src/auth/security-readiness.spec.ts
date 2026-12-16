import { SecurityGovernanceService } from '../super-admin/services/security-governance.service';

describe('P7 Security Readiness Score Calculation Suite', () => {
  let governanceService: SecurityGovernanceService;
  let mockSecOps: { getSecurityHealth: jest.Mock };

  beforeEach(() => {
    mockSecOps = {
      getSecurityHealth: jest.fn().mockResolvedValue({
        overallStatus: 'HEALTHY',
        auditIntegrity: { status: 'HEALTHY' },
      }),
    };

    type GovArgs = ConstructorParameters<typeof SecurityGovernanceService>;
    governanceService = new SecurityGovernanceService(
      {} as unknown as GovArgs[0],
      mockSecOps as unknown as GovArgs[1],
      {} as unknown as GovArgs[2],
      {} as unknown as GovArgs[3],
      {} as unknown as GovArgs[4],
    );
  });

  describe('1. Weighted Readiness Scoring', () => {
    it('calculates score within 0 to 100 range', async () => {
      const { score, breakdown, overallStatus } =
        await governanceService.calculateReadinessScore();

      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(100);
      expect(overallStatus).toBe('HEALTHY');

      expect(breakdown.AUTH.weight).toBe(15);
      expect(breakdown.RLS.weight).toBe(15);
      expect(breakdown.AUDIT.weight).toBe(15);
      expect(breakdown.MFA.weight).toBe(10);
      expect(breakdown.SESSION.weight).toBe(10);
      expect(breakdown.RBAC.weight).toBe(10);
    });
  });
});
