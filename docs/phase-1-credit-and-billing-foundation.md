# Phase 1: Credit & Billing Foundation — Technical Specification & Implementation Guide

## Table of Contents
1. [Executive Summary & Scope](#1-executive-summary--scope)
2. [Credit Economy & Core Accounting Model](#2-credit-economy--core-accounting-model)
   - [2.1 Whole-Integer Economic Model](#21-whole-integer-economic-model)
   - [2.2 Billable Consumption Rates](#22-billable-consumption-rates)
   - [2.3 Mathematical Accounting Invariant](#23-mathematical-accounting-invariant)
   - [2.4 Credit Package Catalog](#24-credit-package-catalog)
3. [Architectural Tradeoffs & Engineering Decisions](#3-architectural-tradeoffs--engineering-decisions)
   - [3.1 Stage-Gated Reservations vs. Per-Lead Micro-Commits](#31-stage-gated-reservations-vs-per-lead-micro-commits)
   - [3.2 Two-Phase Lock (Reserve/Commit) vs. Direct Balance Debit](#32-two-phase-lock-reservecommit-vs-direct-balance-debit)
   - [3.3 Object Storage (S3/GCS) vs. PostgreSQL Transaction Boundaries](#33-object-storage-s3gcs-vs-postgresql-transaction-boundaries)
   - [3.4 Fixed Brief Billing vs. Variable Token Billing](#34-fixed-brief-billing-vs-variable-token-billing)
   - [3.5 Pessimistic Row-Level Locking (`SELECT FOR UPDATE`) vs. Optimistic Locking](#35-pessimistic-row-level-locking-select-for-update-vs-optimistic-locking)
   - [3.6 Lease-Aware Stale Recovery vs. Blind TTL Sweeping](#36-lease-aware-stale-recovery-vs-blind-ttl-sweeping)
4. [Consistency, Idempotency & Edge Cases Handled](#4-consistency-idempotency--edge-cases-handled)
   - [4.1 Idempotency Across Reservation Lifecycles](#41-idempotency-across-reservation-lifecycles)
   - [4.2 Under-Consumption & Zero-Usage Refunds](#42-under-consumption--zero-usage-refunds)
   - [4.3 Exceptional Overage & Account Freeze / Unfreeze](#43-exceptional-overage--account-freeze--unfreeze)
   - [4.4 The Discovery Gate Problem (Fast Audits Race Condition)](#44-the-discovery-gate-problem-fast-audits-race-condition)
   - [4.5 Retry vs. Genuinely New Execution Runs](#45-retry-vs-genuinely-new-execution-runs)
   - [4.6 Database Migration Backfill Strategy](#46-database-migration-backfill-strategy)
5. [Code Changes & Structural Walkthrough](#5-code-changes--structural-walkthrough)
   - [5.1 Database Schema & Migration](#51-database-schema--migration)
   - [5.2 Package Seeder & Configuration](#52-package-seeder--configuration)
   - [5.3 Workspace Provisioning & Signup Bonus](#53-workspace-provisioning--signup-bonus)
   - [5.4 Billing Domain Implementation](#54-billing-domain-implementation)
   - [5.5 Queue & Outbox Dispatcher Updates](#55-queue--outbox-dispatcher-updates)
   - [5.6 Stage 1: Discovery, Crawl, and PSI Audits](#56-stage-1-discovery-crawl-and-psi-audits)
   - [5.7 Stage 1: Join Barrier & Atomic Settlement Coordinator](#57-stage-1-join-barrier--atomic-settlement-coordinator)
   - [5.8 Stage 2: Batch AI Brief Generation & Settlement](#58-stage-2-batch-ai-brief-generation--settlement)
6. [Verification & Test Results](#6-verification--test-results)

---

## 1. Executive Summary & Scope

Phase 1 of RoVe AI's credit and billing engine establishes a multi-tenant, integer-based credit wallet and usage ledger. It coordinates credit accounting across asynchronous worker pipelines (Google Maps Discovery, Web Crawling, PageSpeed/PSI Audits, and AI Opportunity Brief generation).

### In-Scope
- **Organization-level credit wallet**: Multi-tenant wallet (`CreditAccount`) tracking available balance, reserved credits, and lifetime grants.
- **Two-phase reservation lifecycle**: `reserve` $\rightarrow$ `commit` / `release` ensuring credits are held before expensive asynchronous jobs start, committed upon actual verified usage, and refunded if under-consumed or cancelled.
- **Strict whole-integer credit math**: Disallowing floating-point, microcredit, or fractional credit drift across all entities and API routes.
- **Immutable financial ledger**: `CreditLedger` appending transaction records with running `balanceAfter` snapshots.
- **Signup bonus**: Automatic 50-credit wallet allocation and initial ledger entry upon workspace creation.
- **Stage 1 pipeline settlement**: Atomic, single-winner campaign settlement covering Maps leads, crawled pages, and PSI audits.
- **Stage 2 batch brief settlement**: Fixed 5-credit commit per completed Opportunity Brief, batch-scoped reservation and release, with LLM token counts recorded strictly for monitoring.
- **Fault-tolerant stale recovery**: 24-hour lease-aware recovery of abandoned credit reservations that protects actively working jobs.
- **Package seeder**: Database seed script for Starter, Pro, and Agency packs.

### Out-of-Scope (Deferred to Phase 2)
- Stripe checkout session generation and hosted checkout redirects.
- Stripe webhook signatures and payment provider sync.
- Subscription models / recurring billing tables.
- Frontend billing settings and UI dashboards.

---

## 2. Credit Economy & Core Accounting Model

### 2.1 Whole-Integer Economic Model
All credit accounting operations strictly mandate positive or zero whole integers. Floating-point numbers, fractional credits, or microcredits are rejected at domain entry points via `assertPositiveInteger` and `assertNonNegativeInteger`.

```typescript
// apps/api/src/features/billing/credit.types.ts
export function assertPositiveInteger(n: unknown, fieldName: string): asserts n is number {
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0 || !Number.isFinite(n)) {
    throw new BadRequestError(`Invalid ${fieldName}: must be a positive integer, got ${n}`);
  }
}
```

### 2.2 Billable Consumption Rates
Consumption rates are defined as immutable domain constants:

| Resource Operation | Usage Kind | Rate (Credits) | Billing Trigger |
| :--- | :--- | :--- | :--- |
| **Google Maps Discovery** | `MAPS_RECORD` | `1 credit` per lead | Applied once per campaign per unique lead saved |
| **Website Crawl** | `WEBSITE_PAGE` | `1 credit` per page | Stored HTML snapshot page successfully fetched |
| **PageSpeed / PSI Audit** | `LIGHTHOUSE_RUN` | `2 credits` per run | Stored mobile Lighthouse audit result |
| **AI Opportunity Brief** | `BRIEF` | `5 credits` per brief | Successfully generated and stored Brief record |

LLM tokens (`LLM_INPUT_TOKEN`, `LLM_OUTPUT_TOKEN`) are metered and persisted to `UsageEvent` for COGS telemetry and cost analysis, but are **non-billable** in Phase 1.

### 2.3 Mathematical Accounting Invariant
To prevent double spending, phantom balance creation, or credit loss, every operation maintains the fundamental ledger invariant:

$$\sum \text{CreditLedger.amount} = \text{CreditAccount.balance} + \text{CreditAccount.reserved}$$

Every transition modifies the ledger and account atomically:
- **`reserve(N)`**: `balance -= N`, `reserved += N`. Ledger entry: `kind: "RESERVE"`, `amount: 0`. Sum remains unchanged.
- **`commit(actual, reserved)`**:
  - `reserved -= reserved`
  - If $actual \le reserved$: `balance += (reserved - actual)`. Ledger entry: `kind: "COMMIT"`, `amount: -actual`.
  - If $actual > reserved$: overage is debited `balance -= (actual - reserved)`. Ledger entry: `kind: "COMMIT"`, `amount: -actual`.
- **`release(reserved)`**: `reserved -= reserved`, `balance += reserved`. Ledger entry: `kind: "RELEASE"`, `amount: 0`. Sum remains unchanged.
- **`grant(N)`**: `balance += N`, `lifetimeGranted += N`. Ledger entry: `kind: "GRANT"`, `amount: N`.

### 2.4 Credit Package Catalog
Packages use integer cents for currency pricing and stable alphanumeric codes:

```typescript
// apps/api/prisma/seed-packages.ts
const PACKAGES = [
  { code: "starter", name: "Starter", credits: 1500, priceCents: 1900 },   // $19
  { code: "pro",     name: "Pro",     credits: 5000, priceCents: 4900 },   // $49
  { code: "agency",  name: "Agency",  credits: 20000, priceCents: 14900 }, // $149
];
```

The seeder runs idempotently via `pnpm --filter @rove/api db:seed-packages`. It is decoupled from server startup to avoid running redundant DDL/DML on hot reloads.

---

## 3. Architectural Tradeoffs & Engineering Decisions

### 3.1 Stage-Gated Reservations vs. Per-Lead Micro-Commits
- **Alternative Considered**: Committing credits per lead as soon as its individual crawl and PSI audit completed.
- **Decision Chosen**: Stage-Gated Single Commit at Campaign / Batch completion.
- **Tradeoff Analysis**:
  - *Per-lead commits* create massive database transaction churn (hundreds of ledger writes per campaign), heighten row contention on `CreditAccount`, make partial campaign cancellation accounting difficult, and cause race conditions when refunding remaining reserves.
  - *Stage-gated reservations* reserve estimated credits upfront for the entire stage:
    $$\text{estimatedCredits} = \text{maxLeads} \times (1 + \text{CRAWL\_MAX\_PAGES} + 2)$$
    Once the join barrier or scheduler detects that all leads have finished their audits (or failed/skipped), a single atomic transaction commits the exact aggregated usage for the specific `runId` and refunds all remaining credits.

### 3.2 Two-Phase Lock (Reserve/Commit) vs. Direct Balance Debit
- **Alternative Considered**: Immediately deducting estimated credits from `balance` upfront, then crediting back an adjustment when work finishes.
- **Decision Chosen**: Explicit two-phase lock (`balance` vs. `reserved`).
- **Tradeoff Analysis**:
  - Direct deduction distorts the true historical purchase/grant totals, confuses the user into thinking spent credits vanished, and requires complex accounting logic to distinguish a real refund from a transaction rollback.
  - The `reserved` column makes held funds visible in the database. Available balance is `balance`, active in-flight commitments are `reserved`, and the user cannot launch parallel campaigns exceeding their available balance.

### 3.3 Object Storage (S3/GCS) vs. PostgreSQL Transaction Boundaries
- **Problem**: PostgreSQL transactions cannot atomically include Google Cloud Storage or filesystem I/O. If raw HTML or PSI JSON is uploaded inside a DB transaction and the DB transaction fails, orphaned files remain in object storage. If the DB commits first and the object upload fails, records point to non-existent objects.
- **Decision Chosen**: **Idempotent PUT to Object Storage First $\rightarrow$ Atomic PostgreSQL Transaction Second**.
  1. Compute SHA-256 checksum of payload.
  2. Put file to object storage keyed deterministically by hash/runId (idempotent overwrite safe).
  3. Enter PostgreSQL transaction: write `StoredFile` metadata, create domain records (`SnapshotPage`, `TechnicalAudit`), and write `UsageEvent`.
  4. If the DB transaction fails, the unreferenced object in storage is benign and safe for periodic bucket lifecycle cleanup. No incomplete DB state is ever committed.

### 3.4 Fixed Brief Billing vs. Variable Token Billing
- **Alternative Considered**: Charging fractional credits based on exact LLM input/output tokens used.
- **Decision Chosen**: Flat 5 credits per completed brief; tokens recorded for COGS monitoring only.
- **Tradeoff Analysis**:
  - Variable token billing introduces floating-point microcredits, creates pricing anxiety for users whose bills vary depending on lead content length, and complicates marketing pricing tables.
  - Fixed 5-credit billing provides predictable SaaS pricing. Cost variance between models (e.g., Gemini Flash vs. OpenAI GPT-4o) is absorbed by the platform margin, while input/output token counts stored on `UsageEvent` allow accurate gross margin tracking.

### 3.5 Pessimistic Row-Level Locking (`SELECT FOR UPDATE`) vs. Optimistic Locking
- **Alternative Considered**: Optimistic concurrency control using an `@version` counter on `CreditAccount`.
- **Decision Chosen**: Pessimistic Row-Level Locking (`SELECT ... FOR UPDATE`).
- **Tradeoff Analysis**:
  - Optimistic locking aborts concurrent requests on version mismatch, forcing high-volume asynchronous workers to implement complex retry and exponential backoff loops when settling parallel jobs.
  - `SELECT ... FOR UPDATE` serializes wallet balance adjustments cleanly. Because reservation and settlement transactions are lightweight and fast (<10ms), lock hold times are negligible and zero retries are needed.

### 3.6 Lease-Aware Stale Recovery vs. Blind TTL Sweeping
- **Alternative Considered**: Releasing any reservation older than a fixed timeout (e.g. 2 hours).
- **Decision Chosen**: 24-hour lease-aware recovery (`recoverStaleReservations`).
- **Tradeoff Analysis**:
  - Large discovery campaigns with hundreds of leads and rate-limited PageSpeed audits can legally run for tens of minutes or hours. Blind TTL sweeping risks prematurely refunding credits while workers are actively writing results, causing negative balance overages upon final settlement.
  - The stale recovery sweeper:
    1. Only targets reservations open for $> 24$ hours.
    2. Inspects child jobs for that `runId` / `batchId`.
    3. If any job has an active lease (`lockedAt > now - 120s` or status `PROCESSING`), recovery is skipped.
    4. Only abandoned, orphaned reservations are released.

---

## 4. Consistency, Idempotency & Edge Cases Handled

### 4.1 Idempotency Across Reservation Lifecycles
All operations require a unique `idempotencyKey`:
- Stage 1: `res:s1:${organizationId}:${campaignId}:run:${jobId}`
- Stage 2: `res:s2:${organizationId}:${campaignId}:batch:${batchId}`

When `creditService.reserve()` is called with an existing `idempotencyKey`:
```typescript
// apps/api/src/features/billing/credit.service.ts (lines 80-100)
const existing = await this.creditRepo.findReservationByIdempotencyKey(input.idempotencyKey);
if (existing) {
  if (existing.status === "OPEN") {
    // Idempotent retry of active reservation: return without debiting again
    return existing;
  }
  if (existing.status === "CAPTURED") {
    // Idempotent retry of completed run: return captured reservation
    return existing;
  }
  if (existing.status === "RELEASED") {
    throw new ConflictError(`Reservation with idempotencyKey "${input.idempotencyKey}" has already been released.`);
  }
}
```

Usage events also enforce idempotency via unique constraints:
- Maps: `usage:maps:${campaignId}:${runId}:${providerId}`
- Crawl: `usage:crawl:${campaignId}:${runId}:${leadId}`
- PSI: `usage:psi:${campaignId}:${runId}:${leadId}`

Duplicate worker execution ignores `P2002` violations safely without double-metering.

### 4.2 Under-Consumption & Zero-Usage Refunds
Campaigns rarely consume 100% of the estimated credits because:
- Some businesses have no website (`SKIPPED_NO_WEBSITE`).
- Domains are excluded by user rules (`EXCLUDED_EXISTING_CLIENT`).
- Websites block robots (`SKIPPED_BY_ROBOTS`).
- Crawl encounters fewer pages than `CRAWL_MAX_PAGES`.

**Handling**: In `creditService.commit()`, the exact actual credits are passed. The unused reservation difference is returned to available balance:
$$\text{refundAmount} = \text{estimatedCredits} - \text{actualCredits}$$
$$\text{CreditAccount.reserved} \mathrel{-}= \text{estimatedCredits}$$
$$\text{CreditAccount.balance} \mathrel{+}= \text{refundAmount}$$
$$\text{CreditLedger.append}(\text{kind: "COMMIT"}, \text{amount: } -\text{actualCredits})$$

If 0 leads are found, $\text{actualCredits} = 0$, $100\%$ of the reservation is refunded to balance, and the ledger records a 0-cost commit.

### 4.3 Exceptional Overage & Account Freeze / Unfreeze
If unexpected parallel usage or manual admin overrides cause $\text{actualCredits} > \text{estimatedCredits}$:
1. All reserved credits are consumed: $\text{reserved} \mathrel{-}= \text{estimatedCredits}$.
2. The excess overage is debited from balance: $\text{balance} \mathrel{-}= (\text{actualCredits} - \text{estimatedCredits})$.
3. If $\text{balance} < 0$:
   - `CreditAccount.isFrozen` is set to `true`.
   - `CreditAccount.frozenAt` is set to `now()`.
   - A warning is logged.
4. When new credits are granted or purchased (`creditService.grant()`):
   - If `newBalance >= 0` and the account was frozen, `isFrozen` is reset to `false` and `frozenAt` to `null`.

### 4.4 The Discovery Gate Problem (Fast Audits Race Condition)
- **Issue Discovered**: In campaigns with 1 or 2 fast leads, child crawl and PSI audits could complete before Google Maps discovery finished querying all search terms. If `audit-join.ts` checked only whether existing lead audits were terminal, it could declare the campaign complete, settle the reservation, and release unused credits **while discovery was still finding new leads**.
- **Solution Implemented**:
  1. Discovery Job Status Gate in `audit-join.ts` (lines 49-57) and `audit-scheduler.ts` (lines 132-136):
     ```typescript
     const discoverJob = await tx.job.findFirst({
       where: { campaignId: payload.campaignId, kind: "DISCOVER" },
       orderBy: { createdAt: "desc" },
     });
     if (!discoverJob || discoverJob.status !== "COMPLETED") {
       return null; // Skip settlement until discovery completes
     }
     ```
  2. Ordering in `DiscoveryService.discover` (lines 108-115): `setJobStatus(jobId, "COMPLETED")` is executed **before** calling `audits.schedule(campaignId)`. This allows campaigns with 0 leads to trigger idle completion immediately, while ensuring audits cannot settle before discovery marks completion.

### 4.5 Retry vs. Genuinely New Execution Runs
- **Stage 1 (Campaign Run)**:
  - If a user clicks "Run" on an existing campaign, `CampaignService.run()` checks `latestJob(campaignId)`. If a `PENDING` or `PROCESSING` job with an active `CreditReservation` already exists, it treats the call as an in-flight retry: it ensures outbox dispatch and returns the existing campaign without generating a new reservation or double-debiting.
  - Genuinely new runs (e.g. after a previous run finished) create a new `DISCOVER` job whose unique `job.id` forms a fresh `runId`.
- **Stage 2 (Brief Generation)**:
  - When requesting brief generation for a set of leads, `LeadService.generateBriefs()` inspects whether any of the selected leads are already tied to an in-flight `INTERPRET` job with an active `batchId`. If so, it reuses the existing `batchId`.
  - If a client explicitly passes `Idempotency-Key` or `batchId`, that key is respected.
  - A genuinely new request receives a cryptographically random batch identifier (`batch_<hex>`), which creates a separate isolated reservation.

### 4.6 Database Migration Backfill Strategy
When making `CreditReservation.idempotencyKey` `NOT NULL UNIQUE`:
- Existing database environments may contain historical reservation records where `idempotencyKey` was null.
- Applying a raw `ALTER TABLE ... SET NOT NULL` fails immediately on existing null rows.
- **Migration Script** ([20261123180000_credit_and_billing_foundation/migration.sql](file:///Users/apple/Documents/roveAi/apps/api/prisma/migrations/20261123180000_credit_and_billing_foundation/migration.sql)):
  ```sql
  UPDATE "CreditReservation"
  SET "idempotencyKey" = 'legacy:' || "id"
  WHERE "idempotencyKey" IS NULL;

  ALTER TABLE "CreditReservation"
  ALTER COLUMN "idempotencyKey" SET NOT NULL;
  ```
  This backfilled existing records deterministically with zero data loss or downtime.

---

## 5. Code Changes & Structural Walkthrough

### 5.1 Database Schema & Migration
**File**: `apps/api/prisma/schema.prisma`

```prisma
model CreditAccount {
  id              String        @id @default(cuid())
  organizationId  String        @unique
  balance         Int           @default(0)
  reserved        Int           @default(0)
  lifetimeGranted Int           @default(0)
  isFrozen        Boolean       @default(false)
  frozenAt        DateTime?
  // ... relations
}

model CreditReservation {
  id             String            @id @default(cuid())
  organizationId String
  campaignId     String?
  jobId          String?
  runId          String?
  batchId        String?
  idempotencyKey String            @unique
  estimated      Int
  captured       Int               @default(0)
  status         ReservationStatus @default(OPEN)
  // ... indexes & relations
}

model CreditPack {
  id         String   @id @default(cuid())
  code       String   @unique
  name       String
  credits    Int
  priceCents Int
  // ...
}

model UsageEvent {
  id             String         @id @default(cuid())
  organizationId String
  campaignId     String?
  leadId         String?
  jobId          String?
  runId          String?
  batchId        String?
  idempotencyKey String?        @unique
  kind           UsageEventKind
  quantity       Int
  // ...
}

model Job {
  id       String    @id @default(cuid())
  batchId  String?
  // ...
}
```

### 5.2 Package Seeder & Configuration
**File**: `apps/api/src/core/config.ts` (Line 46)
```typescript
SIGNUP_BONUS_CREDITS: z.coerce.number().int().nonnegative().default(50),
```

**File**: `apps/api/prisma/seed-packages.ts` (Lines 1-35)
Created standalone idempotent package seeder utilizing Prisma `upsert`:
```typescript
for (const pack of PACKAGES) {
  await prisma.creditPack.upsert({
    where: { code: pack.code },
    update: { name: pack.name, credits: pack.credits, priceCents: pack.priceCents },
    create: { code: pack.code, name: pack.name, credits: pack.credits, priceCents: pack.priceCents },
  });
}
```

### 5.3 Workspace Provisioning & Signup Bonus
**File**: `apps/api/src/features/workspaces/workspace.repository.ts` (Lines 30-64)
During workspace registration, `create()` executes a nested atomic insert provisioning the organization, owner membership, 50-credit wallet, and initial audit ledger entry:
```typescript
creditAccount: {
  create: {
    balance: bonus,
    reserved: 0,
    lifetimeGranted: bonus,
    isFrozen: false,
  },
},
creditLedger: {
  create: {
    kind: "GRANT",
    amount: bonus,
    balanceAfter: bonus,
    reason: "Workspace signup bonus",
  },
},
```

### 5.4 Billing Domain Implementation
- **`credit.types.ts`**: Defined `CREDIT_RATES` (`MAPS_RECORD: 1`, `WEBSITE_PAGE: 1`, `LIGHTHOUSE_RUN: 2`, `BRIEF: 5`), interfaces, and integer validation guards.
- **`credit.repository.ts`**:
  - `getAccountForUpdate(tx, orgId)`: Acquires pessimistic row lock via `SELECT * FROM "CreditAccount" WHERE "organizationId" = $1 FOR UPDATE`.
  - `appendLedger(tx, data)`: Inserts immutable ledger rows with `balanceAfter` snapshots.
  - `settleStage1InTx(tx, { organizationId, campaignId, runId })`: Runs within an existing caller transaction. Queries billable `UsageEvent` aggregates matching `runId`, computes total actual credits, updates the `CreditReservation` to `CAPTURED`, adjusts account `reserved` and `balance`, and logs the `COMMIT` entry.
- **`credit.service.ts`**:
  - `reserve()`: Verifies available balance, debits balance, credits reserved, creates reservation.
  - `commit()`: Settles actual vs reserved, refunds difference, records commit.
  - `release()`: Cancels reservation and refunds 100% of reserved credits.
  - `grant()`: Increases balance and lifetimeGranted, unfreezes account if restored $\ge 0$.
  - `settleStage2()`: Settles AI briefs batch based on completed Brief records ($N \times 5$).
  - `recoverStaleReservations()`: Scans for reservations $> 24$h old, verifies no active job leases exist, and safely releases abandoned funds.

### 5.5 Queue & Outbox Dispatcher Updates
- **`queue.types.ts`**: Added `runId?: string` and `batchId?: string` to `AuditJobPayload`.
- **`job-dispatcher.ts`** (Lines 130-189):
  - In `CRAWL` and `AUDIT` handlers: Resolves the parent campaign's latest `DISCOVER` job ID and stamps it as `runId` on the payload.
  - In `INTERPRET` handler: Forwards `batchId` to the queue payload.

### 5.6 Stage 1: Discovery, Crawl, and PSI Audits
- **`campaign.service.ts`** (Lines 54-126):
  - Verifies monthly Maps ceilings.
  - Computes Stage 1 estimate: $\text{maxLeads} \times (1 + \text{maxPages} + 2)$.
  - Calls `creditService.reserve({ idempotencyKey: res:s1:..., estimatedCredits })`.
  - Reverts campaign status if reservation fails.
  - On cancellation (`cancel()`), calls `creditService.release()`.
- **`discovery.service.ts`** (Lines 80-116):
  - Ingests leads stamping `runId = jobId` and `idempotencyKey = usage:maps:${campaignId}:${runId}:${providerId}`.
  - Marks `job.status = "COMPLETED"` **before** calling `audits.schedule(campaignId)`.
- **`crawl.service.ts` & `crawl.repository.ts`** (Lines 156-187):
  - Records `WEBSITE_PAGE` usage events with `idempotencyKey = usage:crawl:${campaignId}:${runId}:${leadId}`.
- **`psi.service.ts` & `psi.repository.ts`** (Lines 70-98):
  - Records `LIGHTHOUSE_RUN` usage events with `idempotencyKey = usage:psi:${campaignId}:${runId}:${leadId}`.

### 5.7 Stage 1: Join Barrier & Atomic Settlement Coordinator
**File**: `apps/api/src/features/audits/audit-join.ts` (Lines 49-82)
The Join Barrier coordinates lead audits. When all audits for all leads finish:
1. Verifies discovery job has completed (`discoverJob.status === "COMPLETED"`).
2. Performs atomic status update guarding single-winner coordination:
   ```typescript
   const won = await tx.campaign.updateMany({
     where: { id: payload.campaignId, status: { in: ["PROCESSING", "DISCOVERING"] } },
     data: { status: nextCampaign },
   });
   ```
3. Winning worker (`won.count === 1`) executes `settleStage1InTx` within the exact same database transaction, guaranteeing no campaign can be marked complete with an orphaned `OPEN` reservation.

**File**: `apps/api/src/features/audits/audit-scheduler.ts` (Lines 130-168)
In `completeIfIdle()`, mirrors the exact discovery gate and shared-transaction settlement for campaigns where 0 leads were discovered or no audits were required.

### 5.8 Stage 2: Batch AI Brief Generation & Settlement
- **`lead.schemas.ts`**: Added `batchId` (optional string) and `force` (optional boolean) to `generateBriefSchema`.
- **`lead.controller.ts`** (Lines 83-97): Extracts `batchId` from payload or `Idempotency-Key` / `X-Idempotency-Key` headers.
- **`lead.service.ts`** (Lines 212-300):
  - Resolves batch identity (reusing active batch or creating new deterministic ID).
  - Reserves $N \times 5$ credits where $N$ is count of eligible leads: `res:s2:${organizationId}:${campaignId}:batch:${batchId}`.
  - Creates `INTERPRET` jobs stamped with `batchId` and dispatches via transactional outbox.
- **`interpret.service.ts`** (Lines 94-120):
  - Upon job completion, invokes `checkBatchCompletion(orgId, campaignId, batchId)`.
  - When all jobs for the batch reach terminal status (`pendingCount === 0`), calls `creditService.settleStage2({ organizationId, campaignId, batchId })`.
  - Authoritative settlement counts generated `Brief` records and commits $5 \times \text{briefsCount}$ credits, refunding unused reserves.

---

## 6. Verification & Test Results

### 6.1 Database Integration & Unit Test Suite
File: `apps/api/src/features/billing/credit.service.test.ts`
All **15 / 15 tests passed** against live PostgreSQL:

```text
✓ Credit Validation (Unit Tests)
  ✓ accepts positive integers for reservations and grants
  ✓ rejects zero, negative, and fractional values for positive integer validations
  ✓ accepts zero and positive integers for commit validations
  ✓ rejects negative and fractional values for non-negative validations

✓ Credit Engine & Invariant (Database Integration Tests)
  ✓ preserves invariant on initial signup bonus grant
  ✓ handles grant and package purchase correctly, preserving invariant
  ✓ handles standard reservation and release lifecycle
  ✓ handles exact commit where actualCredits === estimatedCredits
  ✓ handles under-consumption by refunding unused reservation
  ✓ handles zero-usage commit by refunding 100% of reservation
  ✓ handles exceptional overage: debits balance into negative, freezes account, and unfreezes on grant
  ✓ guarantees reservation idempotency across OPEN, CAPTURED, and RELEASED states
  ✓ settles Stage 1 correctly with exact rates and excludes other runs
  ✓ settles Stage 2 correctly at 5 credits per successful brief and refunds remainder
  ✓ stale reservation recovery releases abandoned reservations while protecting active jobs
```

### 6.2 Regression Verification Across System Suites
- `campaign.discovery.test.ts`: **6 / 6 passed** (verified discovery, 429 pause, deduping, and idle completion).
- `lead-scoring.test.ts`: **12 / 12 passed**.
- `job-dispatcher.test.ts`: **passed**.
- `lead.service.test.ts`: **passed**.
- `interpret.service.test.ts`: **passed**.
- `config.test.ts`: **passed**.
- `join.test.ts` & `budget.test.ts`: **passed**.
- `organization.access.test.ts` & `default-superadmin.test.ts`: **passed**.

### 6.3 TypeScript Strict Typecheck
```bash
pnpm --filter @rove/api typecheck
# tsc --noEmit exited with code 0 (0 errors)
```

