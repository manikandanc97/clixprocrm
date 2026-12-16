import { SecurityGovernanceService } from '../super-admin/services/security-governance.service';

describe('P7 Security Governance Service Suite', () => {
  let governanceService: SecurityGovernanceService;
  let mockPrisma: { $queryRaw: jest.Mock };
  let mockSecOps: {
    getSecurityHealth: jest.Mock;
    getSecurityConfig: jest.Mock;
  };
  let mockIntegrity: Record<string, unknown>;
  let mockArchive: Record<string, unknown>;
  let mockIncidents: { getSecurityCenterStatus: jest.Mock };

  beforeEach(() => {
    mockPrisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ 1: 1 }]),
    };

    mockSecOps = {
      getSecurityHealth: jest.fn().mockResolvedValue({
        overallStatus: 'HEALTHY',
        auditIntegrity: { status: 'HEALTHY' },
      }),
      getSecurityConfig: jest.fn().mockReturnValue({
        thresholds: { loginFailureThreshold: 50 },
      }),
    };

    mockIntegrity = {};
    mockArchive = {};
    mockIncidents = {
      getSecurityCenterStatus: jest.fn().mockResolvedValue({
        openIncidents: 0,
        criticalIncidents: 0,
        emergencyMode: false,
      }),
    };

    type GovArgs = ConstructorParameters<typeof SecurityGovernanceService>;
    governanceService = new SecurityGovernanceService(
      mockPrisma as unknown as GovArgs[0],
      mockSecOps as unknown as GovArgs[1],
      mockIntegrity as unknown as GovArgs[2],
      mockArchive as unknown as GovArgs[3],
      mockIncidents as unknown as GovArgs[4],
    );
  });

  describe('1. Posture Aggregation', () => {
    it('returns high readiness posture when all controls are verified', async () => {
      const posture = await governanceService.getSecurityPosture();
      expect(posture.overallStatus).toBe('HEALTHY');
      expect(posture.securityReadinessScore).toBeGreaterThanOrEqual(90);
      expect(posture.controlsSummary.total).toBe(15);
      expect(posture.complianceReadiness[0].readinessStatus).toBe('HIGH');
    });
  });
});
