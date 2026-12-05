-- Plans phase 2: which trial notices (day-10 / day-13 push, trial ended) were already handled
ALTER TABLE families ADD COLUMN IF NOT EXISTS "trialNoticeStage" smallint NOT NULL DEFAULT 0;
