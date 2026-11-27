-- AlterTable: job add batchId and index
ALTER TABLE "job" ADD COLUMN "batchId" VARCHAR(128);
CREATE INDEX "job_batchId_idx" ON "job"("batchId");

-- AlterTable: usage_event add runId, batchId, leadId, jobId, idempotencyKey
ALTER TABLE "usage_event" ADD COLUMN "runId" VARCHAR(128);
ALTER TABLE "usage_event" ADD COLUMN "batchId" VARCHAR(128);
ALTER TABLE "usage_event" ADD COLUMN "leadId" VARCHAR(128);
ALTER TABLE "usage_event" ADD COLUMN "jobId" VARCHAR(128);
ALTER TABLE "usage_event" ADD COLUMN "idempotencyKey" VARCHAR(255);
CREATE UNIQUE INDEX "usage_event_idempotencyKey_key" ON "usage_event"("idempotencyKey");
CREATE INDEX "usage_event_campaignId_runId_idx" ON "usage_event"("campaignId", "runId");
CREATE INDEX "usage_event_batchId_idx" ON "usage_event"("batchId");

-- AlterTable: credit_account add isFrozen, frozenAt
ALTER TABLE "credit_account" ADD COLUMN "isFrozen" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "credit_account" ADD COLUMN "frozenAt" TIMESTAMPTZ;
CREATE INDEX "credit_account_organizationId_isFrozen_idx" ON "credit_account"("organizationId", "isFrozen");

-- AlterTable: credit_reservation add runId, batchId, idempotencyKey with safe backfill
ALTER TABLE "credit_reservation" ADD COLUMN "runId" VARCHAR(128);
ALTER TABLE "credit_reservation" ADD COLUMN "batchId" VARCHAR(128);
ALTER TABLE "credit_reservation" ADD COLUMN "idempotencyKey" VARCHAR(255);

-- Backfill legacy records if any exist
UPDATE "credit_reservation"
SET "idempotencyKey" = 'legacy:' || "id"
WHERE "idempotencyKey" IS NULL;

ALTER TABLE "credit_reservation" ALTER COLUMN "idempotencyKey" SET NOT NULL;
CREATE UNIQUE INDEX "credit_reservation_idempotencyKey_key" ON "credit_reservation"("idempotencyKey");
CREATE INDEX "credit_reservation_organizationId_status_createdAt_idx" ON "credit_reservation"("organizationId", "status", "createdAt");
CREATE INDEX "credit_reservation_campaignId_runId_idx" ON "credit_reservation"("campaignId", "runId");
CREATE INDEX "credit_reservation_batchId_idx" ON "credit_reservation"("batchId");

-- AlterTable: credit_pack add stable code with safe backfill
ALTER TABLE "credit_pack" ADD COLUMN "code" VARCHAR(40);

UPDATE "credit_pack"
SET "code" = lower(regexp_replace("name", '\s+', '-', 'g'))
WHERE "code" IS NULL;

ALTER TABLE "credit_pack" ALTER COLUMN "code" SET NOT NULL;
CREATE UNIQUE INDEX "credit_pack_code_key" ON "credit_pack"("code");

