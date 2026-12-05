-- Plans phase 1: trial + allowances, homework flag, analytics events, AI cost log, trial claims

-- Families: separate AI allowances for Free and trial, the Free plan's PDF, the trial window
ALTER TABLE families ADD COLUMN IF NOT EXISTS "freeAiUsed" integer NOT NULL DEFAULT 0;
ALTER TABLE families ADD COLUMN IF NOT EXISTS "trialAiUsed" integer NOT NULL DEFAULT 0;
ALTER TABLE families ADD COLUMN IF NOT EXISTS "freePdfUsed" integer NOT NULL DEFAULT 0;
ALTER TABLE families ADD COLUMN IF NOT EXISTS "trialStartedAt" timestamp;
ALTER TABLE families ADD COLUMN IF NOT EXISTS "trialEndsAt" timestamp;
ALTER TABLE families ADD COLUMN IF NOT EXISTS "trialSource" varchar(16);

-- Free families keep what they already used of their 5 lifetime checks (until now counted in aiUsageCount)
UPDATE families SET "freeAiUsed" = LEAST("aiUsageCount", 5) WHERE tier = 'free' AND "freeAiUsed" = 0 AND "aiUsageCount" > 0;

-- Tasks: the "homework check" checkbox
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS "isHomework" boolean NOT NULL DEFAULT false;

-- Product analytics events (no personal data)
CREATE TABLE IF NOT EXISTS analytics_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(64) NOT NULL,
  "familyId" uuid,
  "userId" uuid,
  plan varchar(16),
  props jsonb,
  "createdAt" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_analytics_events_name_created ON analytics_events (name, "createdAt");
CREATE INDEX IF NOT EXISTS idx_analytics_events_family_created ON analytics_events ("familyId", "createdAt");

-- One row per billed Anthropic call
CREATE TABLE IF NOT EXISTS ai_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "familyId" uuid,
  purpose varchar(32) NOT NULL,
  model varchar(64) NOT NULL,
  plan varchar(16),
  "inputTokens" integer NOT NULL,
  "outputTokens" integer NOT NULL,
  "cacheReadTokens" integer NOT NULL DEFAULT 0,
  "cacheWriteTokens" integer NOT NULL DEFAULT 0,
  "costUsd" numeric(12,6) NOT NULL,
  succeeded boolean NOT NULL DEFAULT true,
  "taskId" uuid,
  "createdAt" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_family_created ON ai_usage ("familyId", "createdAt");
CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage ("createdAt");

-- "This parent already had a trial" (hash of the normalized email only)
CREATE TABLE IF NOT EXISTS trial_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "emailHash" varchar(64) NOT NULL,
  "familyId" uuid NOT NULL,
  "createdAt" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_trial_claims_email_hash ON trial_claims ("emailHash");
