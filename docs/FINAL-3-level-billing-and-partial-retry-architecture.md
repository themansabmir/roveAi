# 3-Level Billing, Per-Tool Settlement & Partial Retry Architecture

> **Scope:** Complete architectural guide covering the problems in the legacy Stage 1/Stage 2 billing flow, the 6-phase 3-level credit & retry implementation, schema changes, new APIs/functions, frontend retry UX, and stale reservation recovery.

---

## 1. Credit Pricing Model (3 Levels)

Instead of reserving worst-case discovery + crawl + PageSpeed credits for every lead upfront at campaign launch, credits are estimated, reserved, and settled independently at each level:

| Level | Operation | Job Kind | Credit Cost | When Reserved | When Settled / Refunded |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Level 1** | **Discovery** (Google Maps) | `DISCOVER` | **1 credit / lead** | When launching campaign (`CampaignService.run`) | Immediately when `DiscoveryService` finishes (`settleDiscovery`) |
| **Level 2** | **Website Crawl** | `CRAWL` | **1 credit** (fixed / lead) | When running or retrying audit (`LeadService.runAudit`) | Immediately when `CrawlService` finishes or fails (`settleStage2Item` / `releaseStage2Item`) |
| **Level 2** | **PageSpeed / PSI** | `AUDIT` | **2 credits / lead** | When running or retrying audit (`LeadService.runAudit`) | Immediately when `PsiService` finishes or fails (`settleStage2Item` / `releaseStage2Item`) |
| **Level 3** | **AI Sales Brief** | `INTERPRET` | **5 credits / lead** | When requesting briefs (`LeadService.generateBriefs` or `runAudit` with brief) | Immediately when `InterpretService` finishes or fails (`settleStage2Item` / `releaseStage2Item`) |

> **Example:**
> * Launching a **50-lead** discovery campaign reserves **50 credits** (instead of 550).
> * Shortlisting **5 leads** for full technical audit (Crawl + PSI) reserves **15 credits** (`5 × (1 + 2)`).
> * Generating AI briefs for **2 top leads** reserves **10 credits** (`2 × 5`).

---

## 2. Problems in the Previous Implementation

1. **Massive Over-Reservation & Leaked Discovery Credits:**
   * `CampaignService.run()` used `estimateStage1Cost()` (`maxLeads × (1 + 8 + 2) = 11 × maxLeads`), locking **11×** the required credits even though `DiscoveryService` no longer triggers audits automatically.
   * `DiscoveryService` never called `AuditScheduler.completeIfIdle()` (the only place `settleStage1InTx()` lived), and `CampaignRepository.saveLeadsBatch()` didn't stamp `runId` onto `MAPS_RECORD` `UsageEvent` rows. As a result, Stage 1 reservations stayed `OPEN` for 24 hours until the stale sweeper wiped them out.
2. **Hardcoded `1 RU/lead` & No Refunds on Selective Audits:**
   * `LeadService.runAudit()` ignored tool selection and hardcoded `estimatedUnits = dedupedIds.length`.
   * `audit-join.ts` committed 100% of `unitsEstimated` at the end of the entire campaign—even when PSI timed out or Crawl was blocked.
3. **Broken Stage 2 `batchId` Wiring:**
   * `LeadController.generateAiBriefs()` routed through `LeadService.generateBriefsWithScheduler()` → `AuditScheduler.scheduleAiBriefs()`, which created `INTERPRET` jobs **without `batchId`**. `InterpretService` skipped per-lead settlement because `payload.batchId` was `undefined`.
4. **No Retry UI & Rigid Join Barrier:**
   * `ProspectTable.tsx` only showed an audit button for `NOT_AUDITED` leads. `LeadBriefDrawer.tsx` showed *"Auditing Website"* for `FAILED` or `PARTIALLY_COMPLETED` leads.
   * `join.ts` (`leadAuditStatus`) required all 3 modules (`TECHNICAL_SEO`, `WEBSITE_EXPERIENCE`, `PERFORMANCE`) to exist, leaving single-tool runs stuck in `PENDING`, and marked partial successes (Crawl passed, PSI failed) as `FAILED`.
5. **Blind Stale Sweeper:**
   * Used a fixed 24-hour cutoff, lacked `batchId` on `AuditBatch` reservations, and refunded 100% of non-itemized reservations even when some work had already succeeded.

---

## 3. End-to-End 3-Level Workflow

```mermaid
flowchart TD
    A["Level 1: Launch Campaign<br/>(CampaignService.run)"] -->|"Reserve maxLeads x 1 cr (TTL: 1h)"| B["DISCOVER Worker<br/>(DiscoveryService)"]
    B -->|"Saves N leads with runId"| C["Immediate Discovery Settlement<br/>(settleDiscovery: charge N x 1 cr, refund unused)"]

    C --> D["User Triages Leads in Dashboard"]
    D -->|"Selects leads + tools"| E["Level 2: Run Technical Audit<br/>(LeadService.runAudit)"]
    E -->|"Reserve Crawl (1 cr) + PSI (2 cr) items<br/>(TTL: 2h, batchId stamped)"| F{"Parallel Workers"}

    F -->|"CrawlService"| G["CRAWL finishes"]
    G -->|"Success"| G1["Capture 1 cr (kind: CRAWL)"]
    G -->|"Fail / Blocked"| G2["Release 1 cr immediately"]

    F -->|"PsiService"| H["PSI finishes"]
    H -->|"Success"| H1["Capture 2 cr (kind: AUDIT)"]
    H -->|"Timeout / Unreachable"| H2["Release 2 cr immediately"]

    G1 & G2 & H1 & H2 --> I["Join Barrier (publishIfReady)"]
    I -->|"1+ passed, 1+ failed/unrun"| J["auditStatus = PARTIALLY_COMPLETED<br/>UI shows Retry Crawl / Retry PSI"]
    J -->|"User clicks Retry Failed"| E

    I -->|"All requested passed"| K["auditStatus = COMPLETED"]
    K -->|"Level 3: Request AI Brief"| L["LeadService.generateBriefs<br/>Reserve 5 cr/lead (kind: INTERPRET, TTL: 1h)"]
    L --> M["InterpretService"]
    M -->|"Success"| M1["Capture 5 cr"]
    M -->|"Fail / Cancel"| M2["Release 5 cr immediately"]
```

---

## 4. Phase-by-Phase Breakdown of Changes

### Phase 1: Shared 3-Level Pricing & Pre-flight APIs
* **Files:**
  * [packages/billing-shared/src/index.ts](file:///Users/apple/Documents/roveAi/packages/billing-shared/src/index.ts)
  * [apps/api/src/features/billing/credit.types.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.types.ts)
  * [apps/api/src/features/billing/credit.schemas.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.schemas.ts)
  * [apps/api/src/features/billing/credit.repository.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.repository.ts)
  * [apps/api/src/features/billing/credit.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.service.ts)
  * [apps/api/src/features/billing/credit.controller.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.controller.ts)
  * [apps/api/src/features/billing/credit.routes.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.routes.ts)
* **Key Functions & Endpoints Introduced:**
  * `CREDIT_RATES.CRAWL = 1`: Fixed 1 credit per crawl.
  * `estimateDiscoveryCost({ maxLeads })`: Returns `maxLeads × 1` credit.
  * `estimateAuditCost({ leadCount, tools, crawlCount, psiCount, aiBriefCount })`: Computes exact Level 2 (+ optional Level 3) credit cost.
  * `POST /billing/estimate/discovery` (`CreditService.estimateDiscovery`): Pre-flight check for campaign launch (credits + monthly Maps quota).
  * `POST /billing/estimate/audit` (`CreditService.estimateAudit` + `CreditRepository.countAuditableLeadsAndTools`): Pre-flight check for audits. When `retryFailedOnly: true`, inspects existing `TechnicalAudit` rows and counts **only** failed/unrun tools.

> **Example (`estimate/audit` with `retryFailedOnly: true`):**
> * Lead A: Crawl `COMPLETED`, PSI `FAILED` → counts only PSI (`2 cr`).
> * Lead B: Crawl `FAILED`, PSI `COMPLETED` → counts only Crawl (`1 cr`).
> * Lead C: Both `COMPLETED` → skipped (`0 cr`).
> * Response: `totalCredits: 3`, `leadCount: 2`, `crawlRuns: 1`, `psiRuns: 1`.

---

### Phase 2: Minimal Schema Migration & Level 1 Discovery Settlement
* **Schema & Migration:**
  * [schema.prisma](file:///Users/apple/Documents/roveAi/apps/api/prisma/schema.prisma) & [20261129180000_3level_reservation_items_and_ttl/migration.sql](file:///Users/apple/Documents/roveAi/apps/api/prisma/migrations/20261129180000_3level_reservation_items_and_ttl/migration.sql)
  * Added `expiresAt DateTime?` to `CreditReservation` (with index on `(status, expiresAt)`).
  * Added `kind JobKind @default(INTERPRET)` to `CreditReservationItem` and changed unique constraint from `(reservationId, leadId)` to `(reservationId, leadId, kind)`.
* **Key Functions Introduced / Updated:**
  * `CampaignService.run()` ([campaign.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.service.ts)): Reserves `estimateDiscoveryCost({ maxLeads })` with a **1-hour `expiresAt` TTL**.
  * `CampaignRepository.saveLeadsBatch(inputs, runId)` ([campaign.repository.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts)): Stamps `runId` onto `UsageEvent(kind: "MAPS_RECORD")`.
  * `CreditService.settleDiscovery()` ([credit.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.service.ts)) & `DiscoveryService.settleDiscoveryRun()` ([discovery.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/discovery.service.ts)): Immediately commits `savedLeads × 1` and refunds `(maxLeads - savedLeads) × 1` (or releases 100% if 0 leads were saved).

---

### Phase 3: Level 2 Per-Tool Reservation, Immediate Worker Settlement & Partial Retry
* **Smart Tool Filtering & Retry (`LeadService.runAudit` & `AuditScheduler.createJobRows`):**
  * Added `retryFailedOnly` to `selectiveAuditSchema` ([lead.schemas.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.schemas.ts)).
  * `LeadService.runAudit()` ([lead.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.service.ts)) checks each lead's latest `TechnicalAudit` rows when `retryFailedOnly: true`, builds `perLeadTools`, reserves exact `estimateAuditCost` with `batchId` and **2-hour `expiresAt` TTL**, and creates itemized `CreditReservationItem` rows (`kind: "CRAWL"`, `"AUDIT"`, `"INTERPRET"`).
  * `AuditScheduler.createJobRows()` ([audit-scheduler.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts)) accepts `perLeadTools` and `batchId`, stamping `batchId` onto every `CRAWL` and `AUDIT` `Job`.
* **Per-Tool Settlement in Workers:**
  * `CrawlService.settleOrReleaseCrawlItem()` ([crawl.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.service.ts)): Captures `1 cr` (`kind: "CRAWL"`) on success; immediately releases `1 cr` on terminal failure, `BLOCKED`, `UNREACHABLE`, `SKIPPED_BY_ROBOTS`, or `CANCELLED`.
  * `PsiService.settleOrReleasePsiItem()` ([psi.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.service.ts)): Captures `2 cr` (`kind: "AUDIT"`) on success; immediately releases `2 cr` on `PagespeedUnreachableError`, timeout/terminal failure, or `CANCELLED`.
  * Fixed `CrawlRepository.publishIfReady` and `PsiRepository.publishIfReady` to forward the queue publisher so downstream `INTERPRET` jobs dispatch immediately.
* **Partial-Tool Join Barrier (`join.ts` & `audit-join.ts`):**
  * `leadAuditStatus(modules, requiredModules)` ([join.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/join.ts)) derives `requiredModules` from `AuditBatch.toolsRequested` and returns `PARTIALLY_COMPLETED` when at least one module `COMPLETED` while another failed or wasn't requested.
  * `publishIfReady()` ([audit-join.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-join.ts)) stamps `batchId` on `INTERPRET` jobs and releases reserved `INTERPRET` credits (`5 cr`) if all audit modules failed.

---

### Phase 4: Unified Level 3 AI Brief Settlement
* `AuditScheduler.scheduleAiBriefs(campaignId, leadIds, batchId)` & `ensureJob()` ([audit-scheduler.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts)) now stamp `batchId` onto `INTERPRET` `Job` rows.
* `LeadService.generateBriefsWithScheduler()` ([lead.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.service.ts)) sets a **1-hour `expiresAt` TTL**, creates `CreditReservationItem(kind: "INTERPRET", credits: 5)`, and passes `batchId` to `scheduleAiBriefs()`.
* `CreditRepository.countEligibleLeadsForBriefs()` ([credit.repository.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.repository.ts)) now includes both `COMPLETED` and `PARTIALLY_COMPLETED` leads.

---

### Phase 5: Frontend 3-Level Preflight & Retry UI
* **Billing API & Hooks:** Added `estimateDiscovery` / `useEstimateDiscovery` and `estimateAudit` / `useEstimateAudit` in [billingApi.ts](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/billing/infrastructure/billingApi.ts) & [useBilling.ts](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/billing/application/useBilling.ts).
* **Preflight Views:**
  * [NewRunWizard.tsx](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/campaigns/presentation/NewRunWizard.tsx) & [PreflightConfirmModal.tsx](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/billing/presentation/PreflightConfirmModal.tsx) show Discovery-only estimation (`1 cr/lead`).
  * [AuditConfigModal.tsx](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/campaigns/presentation/AuditConfigModal.tsx) uses `estimateAuditCost()` to show live itemized costs (`1 cr` Crawl, `2 cr` PSI, `5 cr` AI Brief).
  * [BillingPage.tsx](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/billing/presentation/BillingPage.tsx) reflects fixed `1 cr` for Website Crawl.
* **Retry Actions:**
  * [ProspectTable.tsx](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/campaigns/presentation/ProspectTable.tsx) & [CampaignDetailPage.tsx](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/campaigns/presentation/CampaignDetailPage.tsx): Added a **Retry Failed Audit** (`<RotateCcw />`) button for `FAILED`, `PARTIALLY_COMPLETED`, `UNREACHABLE`, and `BLOCKED` rows (`retryFailedOnly: true`).
  * [LeadBriefDrawer.tsx](file:///Users/apple/Documents/roveAi/apps/dashboard/src/features/campaigns/presentation/LeadBriefDrawer.tsx): Displays per-module status (**Website Crawl** vs **PageSpeed (PSI)**) and provides **"Retry Failed Audits"**, **"Retry Crawl (1 cr)"**, and **"Retry PSI (2 cr)"** buttons.

---

### Phase 6: Stale Reservation Recovery & Periodic Sweep
* `CreditService.recoverStaleReservations()` ([credit.service.ts](file:///Users/apple/Documents/roveAi/apps/api/src/features/billing/credit.service.ts)):
  * Queries expired reservations (`expiresAt < now`) as well as legacy `expiresAt IS NULL` reservations older than 24h.
  * Checks recent/active job liveness on `batchId` (`PROCESSING` updated within 10 min, active dispatch lease, retry backoff, or undispatched outbox) so crashed workers don't block recovery forever.
  * Recovers only `PENDING` `CreditReservationItem`s (never double-refunding completed tools), and settles any saved `MAPS_RECORD`s via `settleDiscovery()` if a Discovery reservation expired before settling.
* `runRole()` ([run-role.ts](file:///Users/apple/Documents/roveAi/apps/api/src/entries/run-role.ts)): Runs `runOutboxSweep()` every **5 minutes** in the background (with clean shutdown cleanup).
