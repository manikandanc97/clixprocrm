-- Single-company active membership enforcement & enterprise employee invitation metadata

-- 1. Add designation, dataScope, and releasedAt to TenantUser
ALTER TABLE "TenantUser"
  ADD COLUMN IF NOT EXISTS "designation" TEXT,
  ADD COLUMN IF NOT EXISTS "dataScope" "DataScope",
  ADD COLUMN IF NOT EXISTS "releasedAt" TIMESTAMP(3);

-- 2. Enforce at most ONE active company membership per user at PostgreSQL level
CREATE UNIQUE INDEX IF NOT EXISTS "unique_active_tenant_user_per_user"
ON "TenantUser" ("userId")
WHERE "status" = 'ACTIVE';

-- 3. Extend Invitation table with recipient metadata, department, designation, dataScope, inviter, and lifecycle timestamps
ALTER TABLE "Invitation"
  ADD COLUMN IF NOT EXISTS "name" TEXT,
  ADD COLUMN IF NOT EXISTS "departmentId" TEXT,
  ADD COLUMN IF NOT EXISTS "designation" TEXT,
  ADD COLUMN IF NOT EXISTS "dataScope" "DataScope" NOT NULL DEFAULT 'OWN',
  ADD COLUMN IF NOT EXISTS "invitedById" TEXT,
  ADD COLUMN IF NOT EXISTS "acceptedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3);

-- 4. Add foreign keys and lookup indexes for Invitation
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Invitation_departmentId_fkey'
  ) THEN
    ALTER TABLE "Invitation"
      ADD CONSTRAINT "Invitation_departmentId_fkey"
      FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Invitation_invitedById_fkey'
  ) THEN
    ALTER TABLE "Invitation"
      ADD CONSTRAINT "Invitation_invitedById_fkey"
      FOREIGN KEY ("invitedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "Invitation_email_status_idx" ON "Invitation" ("email", "status");
CREATE INDEX IF NOT EXISTS "Invitation_tenantId_status_idx" ON "Invitation" ("tenantId", "status");
