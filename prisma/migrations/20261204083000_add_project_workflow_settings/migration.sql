-- Add persisted workflow settings to Nocturne projects.
-- IF NOT EXISTS safely adopts the column created by the earlier emergency repair
-- while Prisma records this migration in _prisma_migrations going forward.
-- This is additive and does not alter existing project rows or EZCopyRight tables.
ALTER TABLE "nocturne"."Project"
ADD COLUMN IF NOT EXISTS "workflowSettings" TEXT NOT NULL DEFAULT '{}';
