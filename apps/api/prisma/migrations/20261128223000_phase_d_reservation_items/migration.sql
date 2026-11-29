-- Phase D: Individual Lead-Level Stage 2 Settlement
-- Safe additive migration: adds CreditReservationItemStatus enum and credit_reservation_item table.

-- 1. Create enum if not exists
DO $$ BEGIN
  CREATE TYPE "CreditReservationItemStatus" AS ENUM ('PENDING', 'CAPTURED', 'RELEASED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- 2. Create credit_reservation_item table
CREATE TABLE IF NOT EXISTS "credit_reservation_item" (
  "id" TEXT NOT NULL,
  "reservationId" TEXT NOT NULL,
  "leadId" TEXT NOT NULL,
  "jobId" TEXT,
  "credits" INTEGER NOT NULL,
  "status" "CreditReservationItemStatus" NOT NULL DEFAULT 'PENDING',
  "settledAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL,

  CONSTRAINT "credit_reservation_item_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credit_reservation_item_credits_positive" CHECK ("credits" > 0)
);

-- 3. Indexes & Foreign Key
CREATE UNIQUE INDEX IF NOT EXISTS "credit_reservation_item_reservationId_leadId_key"
  ON "credit_reservation_item"("reservationId", "leadId");

CREATE INDEX IF NOT EXISTS "credit_reservation_item_reservationId_status_idx"
  ON "credit_reservation_item"("reservationId", "status");

CREATE INDEX IF NOT EXISTS "credit_reservation_item_leadId_idx"
  ON "credit_reservation_item"("leadId");

DO $$ BEGIN
  ALTER TABLE "credit_reservation_item"
    ADD CONSTRAINT "credit_reservation_item_reservationId_fkey"
    FOREIGN KEY ("reservationId") REFERENCES "credit_reservation"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
