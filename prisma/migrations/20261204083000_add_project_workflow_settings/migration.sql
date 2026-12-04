-- Add persisted workflow settings to Nocturne projects.
-- This is additive: existing project data and the separate EZCopyRight schema remain untouched.
ALTER TABLE "nocturne"."Project"
ADD COLUMN "workflowSettings" TEXT NOT NULL DEFAULT '{}';
