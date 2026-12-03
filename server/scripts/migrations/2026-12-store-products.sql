-- Product store (AliExpress) snapshot columns on rewards.
-- Additive and nullable only: safe to run before or after deploying the code
-- that uses them; existing rows are untouched. Production runs with
-- DB_SYNCHRONIZE=false, so this must be applied by hand BEFORE deploying.
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "affiliateUrlCreatedAt" timestamp NULL;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "productId" varchar(32) NULL;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "productTitle" text NULL;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "productPrice" numeric(10,2) NULL;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "productCurrency" varchar(8) NULL;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "productSyncedAt" timestamp NULL;
