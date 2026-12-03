-- Purchase reminders and price-drop alerts for store rewards (services/rewardAlerts.ts)
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "productBasePrice" numeric(10,2);
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "priceAlertPrice" numeric(10,2);
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "priceAlertSentAt" timestamp;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "purchaseLinkOpenedAt" timestamp;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS "purchaseReminderSentAt" timestamp;
-- Rewards already bought before this feature: no reminder (the parent may have ordered them already)
UPDATE rewards SET "purchaseReminderSentAt" = now() WHERE status = 'completed' AND "purchaseReminderSentAt" IS NULL;
-- Existing store rewards: their current saved price becomes the baseline
UPDATE rewards SET "productBasePrice" = "productPrice" WHERE "productId" IS NOT NULL AND "productBasePrice" IS NULL;
