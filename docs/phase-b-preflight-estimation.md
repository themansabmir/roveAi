# Phase B — Pre-flight Estimation Implementation

## Overview

Phase B introduces shared Stage 1 and Stage 2 credit estimation logic, pre-flight estimation API endpoints, and atomic reservation + job creation across campaign runs and brief generation. All Phase A invariants (ledger consistency, non-negative balance/reserved constraints, `NEEDS_RECONCILIATION` blocking, FIFO grant reconciliation, and wallet-first locking) are preserved.

---

## 1. Shared Estimation Package (`@rove/billing-shared`)

Created `packages/billing-shared/` and linked as `"@rove/billing-shared": "workspace:*"` in both `apps/api/package.json` and `apps/dashboard/package.json` so frontend and backend share identical integer-based pricing and estimation logic.

### Files Created
- `packages/billing-shared/package.json`
- `packages/billing-shared/tsconfig.json`
- `packages/billing-shared/src/index.ts`
- `packages/billing-shared/src/index.test.ts`

### Exported Constants & Functions
- `CREDIT_RATES`:
  - `MAPS_RECORD`: `1`
  - `WEBSITE_PAGE`: `1`
  - `LIGHTHOUSE_RUN`: `2`
  - `BRIEF`: `5`
- `DEFAULT_CRAWL_MAX_PAGES`: `8`
- `estimateStage1Cost({ maxLeads, maxPages? })`: Computes `maxLeads * (1 + maxPages + 2)` and returns `{ totalCredits, breakdown: { mapsRecords, mapsCredits, websitePages, crawlCredits, psiRuns, psiCredits, maxPagesPerLead } }`.
- `estimateStage2Cost({ eligibleLeadCount })`: Computes `eligibleLeadCount * CREDIT_RATES.BRIEF` and returns `{ totalCredits, eligibleLeadCount, creditsPerBrief }`.
- `computePreflightStatus({ estimatedCredits, availableCredits, uncoveredCredits? })`: Returns `{ estimatedCredits, availableCredits, remainingAfter, shortfall, sufficient, needsReconciliation }`. If `uncoveredCredits > 0`, `sufficient` is `false` regardless of balance.

### Re-exports in API
- `apps/api/src/features/billing/credit.types.ts` now re-exports `CREDIT_RATES`, `DEFAULT_CRAWL_MAX_PAGES`, `estimateStage1Cost`, `estimateStage2Cost`, `computePreflightStatus`, and their TypeScript types from `@rove/billing-shared`, plus defines `Stage1EstimationView` and `Stage2EstimationView`.

---

## 2. Pre-flight Estimation APIs

### Routes (`apps/api/src/features/billing/credit.routes.ts`)
Mounted under `/api/organizations/:organizationId/billing` (protected by `requireAuth()` and `requireOrgAccess()`):

| Method | Path | Request Body | Response |
| :--- | :--- | :--- | :--- |
| `POST` | `/estimate/stage1` | `{ maxLeads: number }` (1–100) | `{ data: Stage1EstimationView }` |
| `POST` | `/estimate/stage2` | `{ campaignId: string, leadIds: string[], force?: boolean }` | `{ data: Stage2EstimationView }` |

### Validation (`apps/api/src/features/billing/credit.schemas.ts`)
- `EstimateStage1Schema`: Validates `maxLeads` as integer between `1` and `100`.
- `EstimateStage2Schema`: Validates `campaignId` (non-empty string), `leadIds` (1–50 non-empty strings), and optional `force` boolean.

### Repository & Service (`credit.repository.ts`, `credit.service.ts`, `credit.controller.ts`)
- `CreditRepository.sumUncoveredReconciliation(client, organizationId)`: Generalized to accept `DbClient` (`PrismaClient | Prisma.TransactionClient`) so both transactional and read-only pre-flight paths can use it.
- `CreditRepository.countEligibleLeadsForBriefs(organizationId, campaignId, leadIds, force, client)`: Counts `campaignLead` rows belonging to the organization and campaign with `auditStatus = "COMPLETED"` (and `aiStatus != "COMPLETED"` unless `force` is `true`).
- `CreditService.estimateStage1(organizationId, { maxLeads })`: Reads `CRAWL_MAX_PAGES` from `loadConfig()`, fetches wallet balance (throwing `InternalServerError` if missing) and uncovered reconciliation total, and returns `{ estimation, preflight }`.
- `CreditService.estimateStage2(organizationId, { campaignId, leadIds, force })`: Counts eligible leads, fetches wallet balance and uncovered reconciliation total, and returns `{ estimation, preflight }`.

---

## 3. Atomic Reservation & Job Creation

### `CreditService.reserveInTx(tx, account, input)`
Extracted the core reservation logic from `CreditService.reserve()` into `reserveInTx()` so callers that already hold a `FOR UPDATE` wallet lock inside a `prisma.$transaction` can reserve credits atomically alongside job creation. `CreditService.reserve()` delegates to `reserveInTx()` inside its own transaction.

### `CampaignService.run()` (`apps/api/src/features/campaigns/campaign.service.ts`)
- Uses `estimateStage1Cost({ maxLeads: existing.maxLeads, maxPages: config.CRAWL_MAX_PAGES })` instead of an inline formula.
- Wraps `creditRepo.getAccountForUpdate(tx, organizationId)` → `repository.createJob(campaignId, organizationId, tx)` → `creditService.reserveInTx(tx, account, ...)` inside a single `prisma.$transaction`.
- If `reserveInTx` throws `PaymentRequiredError` (HTTP 402) or any other error, the transaction rolls back so **no orphaned `Job` row is created**, and the `catch` block reverts `campaign.status` to its previous state.
- `dispatcher.dispatchJob(job.id)` runs only after the transaction commits.

### `LeadService.generateBriefs()` (`apps/api/src/features/campaigns/lead.service.ts`)
- Uses `estimateStage2Cost({ eligibleLeadCount: eligible.length })`.
- Wraps the entire batch resolution, eligibility query, `creditService.reserveInTx()`, `INTERPRET` job creation, and `campaignLead.updateMany({ aiStatus: "PENDING" })` inside a single `prisma.$transaction` guarded by `creditRepo.getAccountForUpdate(tx, organizationId)` (`FOR UPDATE` wallet lock).
- Concurrent overlapping brief-generation requests are serialized by the wallet lock: the second request observes the `PENDING` `INTERPRET` job created by the first, reuses its `batchId`, and hits `reserveInTx`'s idempotency check without double-reserving credits.
- `dispatcher.dispatchJob(jobId)` runs for queued jobs only after the transaction commits.
- On `PaymentRequiredError` (402), the transaction rolls back completely: zero `INTERPRET` jobs are created and `aiStatus` is unchanged.

---

## 4. Verification & Test Coverage

- `packages/billing-shared/src/index.test.ts`: 11 unit tests covering Stage 1 & Stage 2 cost formulas, default/explicit `maxPages`, sufficiency, shortfalls, and `NEEDS_RECONCILIATION` blocking.
- `apps/api/src/features/billing/credit.routes.test.ts`: HTTP route tests for `POST /estimate/stage1` and `POST /estimate/stage2` (happy paths, shortfalls, reconciliation blocking, 400 validation errors, 402 error formatting).
- `apps/api/src/features/billing/credit.service.test.ts`: Integration tests against PostgreSQL covering `estimateStage1`, `estimateStage2`, `CampaignService.run()` 402 rollback & concurrent runs, and `LeadService.generateBriefs()` 402 rollback & concurrent overlapping requests.

