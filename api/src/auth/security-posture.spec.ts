import { SecurityGovernanceService } from '../super-admin/services/security-governance.service';

describe('P7 Security Posture & Critical Override Suite', () => {
  let governanceService: SecurityGovernanceService;
  let mockPrisma: Record<string, unknown>;
  let mockSecOps: { getSecurityHealth: jest.Mock };
  let mockIncidents: { getSecurityCenterStatus: jest.Mock };

  beforeEach(() => {
    mockPrisma = {};
    mockSecOps = {
      getSecurityHealth: jest.fn().mockResolvedValue({
        overallStatus: 'HEALTHY',
        auditIntegrity: { status: 'HEALTHY' },
      }),
    };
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
      {} as unknown as GovArgs[2],
      {} as unknown as GovArgs[3],
      mockIncidents as unknown as GovArgs[4],
    );
  });

  describe('1. Critical Control Failure Override', () => {
    it('forces overall status to CRITICAL if HMAC audit chain is degraded', async () => {
      mockSecOps.getSecurityHealth = jest.fn().mockResolvedValue({
        overallStatus: 'DEGRADED',
        auditIntegrity: { status: 'CRITICAL' },
      });

      const { overallStatus } =
        await governanceService.calculateReadinessScore();
      expect(overallStatus).toBe('CRITICAL');
    });
  });
});
