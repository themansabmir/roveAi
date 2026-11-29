# End-to-End Credit & Billing Lifecycle Workflow

> **Scope**: This document traces the complete execution flow of RoVe AI's credit, usage metering, and billing system. It maps out the exact runtime path from the instant a user triggers a campaign run through Google Maps discovery, website crawling, Lighthouse/PageSpeed audits, the join barrier, atomic Stage 1 settlement, on-demand AI Opportunity Brief generation, and Stage 2 batch settlement.

---

## 1. Architectural Blueprint & Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Client
    participant CS as CampaignService
    participant CR as CreditService
    participant DB as PostgreSQL (Neon)
    participant JD as JobDispatcher
    participant DS as DiscoveryService
    participant AS as AuditScheduler
    participant CW as CrawlService
    participant PW as PsiService
    participant JB as JoinBarrier (audit-join)
    participant LS as LeadService
    participant IS as InterpretService

    %% Stage 1: Campaign Trigger & Pre-flight Reservation
    Note over User, DB: ─── STAGE 1: CAMPAIGN RUN & RESERVATION ───
    User->>CS: POST /campaigns/:id/run
    CS->>CS: Check in-flight jobs (retry idempotency)
    CS->>DB: Check monthly Maps ceiling
    CS->>CS: Calculate estimate: maxLeads * (1 + maxPages + 2)
    CS->>CR: reserve({ idempotencyKey, estimatedCredits, runId: job.id })
    CR->>DB: SELECT FOR UPDATE "CreditAccount"
    CR->>DB: balance -= estimated, reserved += estimated
    CR->>DB: Insert "CreditReservation" (OPEN) & "CreditLedger" (RESERVE)
    CS->>JD: dispatchJob(discoverJob.id)

    %% Stage 1: Discovery Worker
    Note over DS, DB: ─── STAGE 1: DISCOVERY & USAGE METERING ───
    JD->>DS: Process DISCOVER job
    loop For each discovered unique lead
        DS->>DB: saveLead() -> Insert "Business" & "CampaignLead"
        DS->>DB: Insert "UsageEvent" (MAPS_RECORD, quantity: 1, runId: jobId)
    end
    DS->>DB: Update DISCOVER job status -> "COMPLETED"
    DS->>AS: schedule(campaignId)

    %% Stage 1: Audits (Crawl & PSI)
    Note over AS, DB: ─── STAGE 1: TECHNICAL AUDITS & USAGE METERING ───
    AS->>DB: Create child CRAWL and AUDIT (PSI) Jobs
    AS->>JD: dispatchJob(crawlJob.id) & dispatchJob(psiJob.id)
    JD->>JD: Resolve runId from parent DISCOVER job
    JD->>CW: Queue CRAWL payload (stamped with runId)
    JD->>PW: Queue PSI payload (stamped with runId)

    par Crawl Execution
        CW->>CW: Fetch website HTML & upload to Object Storage
        CW->>DB: Insert "StoredFile", "WebsiteSnapshot", "SnapshotPage"
        CW->>DB: Insert "UsageEvent" (WEBSITE_PAGE, quantity: 1, runId, leadId)
        CW->>JB: publishIfReady(leadId, runId)
    and PSI Execution
        PW->>PW: Run Google PageSpeed API & upload report
        PW->>DB: Insert "TechnicalAudit" findings
        PW->>DB: Insert "UsageEvent" (LIGHTHOUSE_RUN, quantity: 1, runId, leadId)
        PW->>JB: publishIfReady(leadId, runId)
    end

    %% Stage 1: Join Barrier & Atomic Settlement
    Note over JB, DB: ─── STAGE 1: JOIN BARRIER & ATOMIC SETTLEMENT ───
    JB->>DB: Advisory Lock per-lead: pg_advisory_xact_lock(leadId)
    JB->>DB: Check all module audits terminal -> Update lead auditStatus
    JB->>DB: Discovery Gate: Check discoverJob.status === "COMPLETED"
    JB->>DB: Check all campaign leads terminal
    JB->>DB: Single-Winner update: Campaign status -> "COMPLETED"
    alt Worker won update (won.count === 1)
        JB->>CR: settleStage1InTx(tx, { campaignId, runId })
        CR->>DB: Aggregate UsageEvents for this exact runId
        CR->>DB: actualCredits = maps*1 + pages*1 + psi*2
        CR->>DB: refund = estimatedCredits - actualCredits
        CR->>DB: reserved -= estimatedCredits, balance += refund
        CR->>DB: Update "CreditReservation" status -> "CAPTURED"
        CR->>DB: Insert "CreditLedger" (kind: "COMMIT", amount: -actualCredits)
    end

    %% Stage 2: Brief Generation Trigger & Batch Reservation
    Note over User, DB: ─── STAGE 2: BATCH AI BRIEFS & RESERVATION ───
    User->>LS: POST /campaigns/:id/leads/brief { leadIds }
    LS->>LS: Resolve batchId (reuse active in-flight or generate new batch_<hex>)
    LS->>DB: findLeadsForBriefGeneration() -> filter eligible
    LS->>CR: reserve({ idempotencyKey, estimatedCredits: eligible.length * 5, batchId })
    CR->>DB: SELECT FOR UPDATE "CreditAccount"
    CR->>DB: balance -= estimated, reserved += estimated
    CR->>DB: Insert "CreditReservation" (OPEN) & "CreditLedger" (RESERVE)
    LS->>DB: Create INTERPRET Jobs stamped with batchId
    LS->>JD: dispatchJob(interpretJob.id)

    %% Stage 2: AI Synthesis & Batch Settlement
    Note over IS, DB: ─── STAGE 2: AI SYNTHESIS & BATCH SETTLEMENT ───
    JD->>IS: Process INTERPRET job (stamped with batchId)
    IS->>IS: Synthesize Brief via LLM (Gemini / OpenAI)
    IS->>DB: Insert "Brief", "LeadScore" & Update lead aiStatus -> "COMPLETED"
    IS->>DB: Insert "UsageEvent" (LLM_INPUT_TOKEN & LLM_OUTPUT_TOKEN - telemetry only)
    IS->>DB: Update INTERPRET job status -> "COMPLETED"
    IS->>IS: checkBatchCompletion(batchId)
    alt All jobs in batch reach terminal status (pendingCount === 0)
        IS->>CR: settleStage2({ organizationId, campaignId, batchId })
        CR->>DB: Count successfully generated Brief records in batch
        CR->>DB: actualCredits = completedBriefs * 5
        CR->>DB: refund = estimatedCredits - actualCredits
        CR->>DB: reserved -= estimatedCredits, balance += refund
        CR->>DB: Update "CreditReservation" status -> "CAPTURED"
        CR->>DB: Insert "CreditLedger" (kind: "COMMIT", amount: -actualCredits)
    end
```

---

## 2. Stage 1: Campaign Trigger & Pre-flight Reservation

### 2.1 The HTTP Request & Controller
When an agency user initiates a campaign run:
- **HTTP Route**: `POST /api/organizations/:organizationId/campaigns/:campaignId/run`
- **Controller**: `CampaignController.run` invokes `CampaignService.run(organizationId, campaignId)`.

### 2.2 Retry Idempotency & In-Flight Check
**File**: `apps/api/src/features/campaigns/campaign.service.ts` (lines 58–75)
Before modifying state or debiting credits, the system checks whether this request is a network retry of an already active execution:

```typescript
// 1. Check if there is an active execution run (in-flight retry)
const latestJob = await this.repository.latestJob(campaignId);
if (
  latestJob &&
  (latestJob.status === "PENDING" || latestJob.status === "PROCESSING")
) {
  const activeRes = await this.creditRepo.findActiveReservationForRun(
    organizationId,
    campaignId,
    latestJob.id
  );
  if (activeRes) {
    console.log(`[CampaignService.run] 🔄 In-flight retry for campaign ${campaignId} run ${latestJob.id}`);
    // Ensure dispatched without re-reserving credits
    await this.dispatcher.dispatchJob(latestJob.id);
    return this.get(organizationId, campaignId);
  }
}
```
*Why this matters*: Prevents double-reserving or spawning parallel duplicate discover jobs if a user double-clicks the "Run" button or an HTTP client automatically retries on timeout.

### 2.3 Pre-flight Quota Checks
**File**: `apps/api/src/features/campaigns/campaign.service.ts` (lines 86–94)
Validates monthly guardrails against `Organization.mapsRecordLimit` (e.g. 1,000 leads/mo):
```typescript
const [used, limit] = await Promise.all([
  this.repository.mapsUsedThisMonth(organizationId),
  this.repository.mapsRecordLimit(organizationId),
]);
if (used + existing.maxLeads > limit) {
  await this.repository.setCampaignStatus(campaignId, existing.status);
  throw new BadRequestError("This run would exceed the monthly Maps record ceiling.");
}
```

### 2.4 Pre-flight Reservation Sizing & Lock
**File**: `apps/api/src/features/campaigns/campaign.service.ts` (lines 96–120)
1. **Estimate Formula**:
   $$\text{estimatedCredits} = \text{maxLeads} \times (1 \text{ [Maps]} + \text{CRAWL\_MAX\_PAGES} \text{ [Crawl]} + 2 \text{ [PSI]})$$
   *Example*: For `maxLeads = 10` and `CRAWL_MAX_PAGES = 8`:
   $$\text{estimatedCredits} = 10 \times (1 + 8 + 2) = 110 \text{ credits}$$
2. **Atomic Reservation Creation**:
   Creates the `DISCOVER` job in PostgreSQL, generating the authoritative `runId = job.id`:
   ```typescript
   job = await this.repository.createJob(campaignId, organizationId);

   await this.creditService.reserve({
     organizationId,
     idempotencyKey: `res:s1:${organizationId}:${campaignId}:run:${job.id}`,
     estimatedCredits,
     campaignId,
     runId: job.id,
     jobId: job.id,
   });
   ```
3. **Pessimistic Row Lock in `CreditService.reserve`**:
   **File**: `apps/api/src/features/billing/credit.service.ts` (lines 60–140)
   ```typescript
   return this.repository.prisma.$transaction(async (tx) => {
     // Row-level lock ensures serial balance modification
     const account = await this.repository.getAccountForUpdate(tx, input.organizationId);
     
     if (account.balance < input.estimatedCredits) {
       throw new BadRequestError(
         `Insufficient credit balance. Required: ${input.estimatedCredits}, Available: ${account.balance}.`
       );
     }

     const newBalance = account.balance - input.estimatedCredits;
     const newReserved = account.reserved + input.estimatedCredits;

     await this.repository.updateAccount(tx, input.organizationId, {
       balance: newBalance,
       reserved: newReserved,
     });

     const reservation = await this.repository.createReservation(tx, { ... });
     await this.repository.appendLedger(tx, {
       organizationId: input.organizationId,
       kind: "RESERVE",
       amount: 0,
       balanceAfter: newBalance,
       reason: `Reserved ${input.estimatedCredits} credits for run ${input.runId}`,
       reservationId: reservation.id,
     });

     return reservation;
   });
   ```

### 2.5 Outbox Dispatch
Once credits are securely locked in the database, the job is dispatched via `JobDispatcher.dispatchJob(job.id)`, publishing an outbox message to the `campaign.discover` queue.

---

## 3. Stage 1: Discovery & Lead Metering

### 3.1 Worker Execution & Ingestion
- **Queue**: `campaign.discover`
- **Worker**: `DiscoveryService.run()` $\rightarrow$ `discover()`

### 3.2 Lead Deduplication & Usage Metering
**File**: `apps/api/src/features/campaigns/campaign.repository.ts` (lines 490–529)
For every unique lead returned by Google Maps:
1. `business = createOrFindExistingBusiness(row)`
2. `lead = createCampaignLead(campaignId, business.id)`
3. **Authoritative Billable Usage Recording**:
   ```typescript
   const eventIdempotencyKey = input.runId
     ? `usage:maps:${input.campaignId}:${input.runId}:${input.providerId}`
     : undefined;

   await this.prisma.usageEvent.create({
     data: {
       organizationId: input.organizationId,
       campaignId: input.campaignId,
       runId: input.runId ?? null,
       leadId: lead.id,
       idempotencyKey: eventIdempotencyKey,
       kind: "MAPS_RECORD",
       quantity: 1,
     },
   });
   ```
*Idempotency*: If discovery retries, the unique constraint on `idempotencyKey` prevents duplicate `MAPS_RECORD` usage events from being inserted.

### 3.3 Handoff to Audit Scheduler
**File**: `apps/api/src/features/campaigns/discovery.service.ts` (lines 108–116)
```typescript
console.log(`[DiscoveryService.discover] 🏁 Discovery finished with ${saved}/${campaign.maxLeads} leads saved.`);
await this.repository.setJobStatus(jobId, "COMPLETED");
console.log(`[DiscoveryService.discover] ✨ DISCOVER Job ${jobId} status -> COMPLETED`);

const status = await this.repository.campaignStatus(campaignId);
if (status === "DISCOVERING") {
  console.log(`[DiscoveryService.discover] ⏩ Handoff: Triggering AuditScheduler.schedule(${campaignId})`);
  await this.audits.schedule(campaignId);
}
```
*Crucial Ordering*: The `DISCOVER` job status is set to `COMPLETED` **before** calling `audits.schedule(campaignId)`. This satisfies the **Discovery Gate** when there are 0 leads, enabling instant idle completion.

---

## 4. Stage 1: Technical Auditing (Crawl & PSI)

### 4.1 Scheduling Child Audit Jobs
**File**: `apps/api/src/features/audits/audit-scheduler.ts` (lines 49–115)
`AuditScheduler.schedule(campaignId)`:
1. Finds all qualified leads with `websiteClass: "OWNED_SITE"` in `auditStatus: "PENDING"`.
2. Transition campaign status from `DISCOVERING` to `PROCESSING`.
3. Creates two distinct child jobs for each lead:
   - `Job` (kind: `CRAWL`, status: `PENDING`)
   - `Job` (kind: `AUDIT`, status: `PENDING`)
4. Dispatches both jobs via `JobDispatcher`.

### 4.2 Dispatcher Stamping `runId`
**File**: `apps/api/src/features/jobs/job-dispatcher.ts` (lines 130–174)
When `JobDispatcher.dispatchJob(jobId)` runs for `CRAWL` or `AUDIT`:
```typescript
case "CRAWL": {
  queueName = CRAWL_QUEUE;
  const discoverJob = await this.prisma.job.findFirst({
    where: { campaignId: job.campaignId, kind: "DISCOVER" },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const p: AuditJobPayload = {
    organizationId: job.organizationId,
    campaignId: job.campaignId,
    leadId: job.leadId ?? "",
    businessId: job.lead?.businessId ?? "",
    jobId: job.id,
    url,
    runId: discoverJob?.id, // STAMPS DISCOVER JOB ID AS RUN ID
  };
  payload = p;
  break;
}
```
*Why this matters*: Child crawl and PSI jobs know which parent execution run created them.

### 4.3 Web Crawl Execution & Usage Recording
**Files**: `apps/api/src/features/audits/crawl.service.ts` & `crawl.repository.ts`
1. Worker crawls up to `CRAWL_MAX_PAGES` (default 8).
2. HTML content is stored in object storage (local or GCS).
3. Metadata rows are stored in `WebsiteSnapshot` and `SnapshotPage`.
4. Usage event is recorded for each stored page:
   ```typescript
   // apps/api/src/features/audits/crawl.repository.ts (lines 164–180)
   const idempotencyKey = runId && leadId
     ? `usage:crawl:${campaignId}:${runId}:${leadId}`
     : undefined;

   await this.prisma.usageEvent.create({
     data: {
       organizationId,
       campaignId,
       runId: runId ?? null,
       leadId: leadId ?? null,
       jobId: jobId ?? null,
       idempotencyKey,
       kind: "WEBSITE_PAGE",
       quantity: 1,
     },
   });
   ```
5. Crawl completes and triggers Join Barrier callback: `publishIfReady(leadId, runId)`.

### 4.4 Lighthouse / PSI Execution & Usage Recording
**Files**: `apps/api/src/features/audits/psi.service.ts` & `psi.repository.ts`
1. Worker runs PageSpeed Insights API with mobile profile.
2. Extracts Core Web Vitals (LCP, CLS, INP) and audit findings.
3. Persists structured record to `TechnicalAudit` (`module: "PERFORMANCE"`).
4. Records `LIGHTHOUSE_RUN` usage event:
   ```typescript
   // apps/api/src/features/audits/psi.repository.ts (lines 75–91)
   const idempotencyKey = runId && leadId
     ? `usage:psi:${campaignId}:${runId}:${leadId}`
     : undefined;

   await this.prisma.usageEvent.create({
     data: {
       organizationId,
       campaignId,
       runId: runId ?? null,
       leadId: leadId ?? null,
       jobId: jobId ?? null,
       idempotencyKey,
       kind: "LIGHTHOUSE_RUN",
       quantity: 1,
     },
   });
   ```
5. PSI completes and triggers Join Barrier callback: `publishIfReady(leadId, runId)`.

---

## 5. Stage 1: Join Barrier & Atomic Settlement Coordinator

### 5.1 Per-Lead Advisory Lock
**File**: `apps/api/src/features/audits/audit-join.ts` (lines 21–48)
`publishIfReady` is invoked twice per lead (once when Crawl finishes, once when PSI finishes):
```typescript
await prisma.$transaction(async (tx) => {
  // Advisory lock serializes parallel completions for the same lead
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${payload.leadId}, ${0}::bigint))`;

  const audits = await tx.technicalAudit.findMany({
    where: { leadId: payload.leadId, module: { in: REQUIRED_MODULES } },
    select: { module: true, status: true },
  });

  const status = leadAuditStatus([...]);
  if (!status) {
    // Sibling module (e.g. PSI) is still running. Exit lock cleanly.
    return null;
  }

  // Both modules terminal: Update lead auditStatus (COMPLETED / FAILED / etc.)
  await tx.campaignLead.updateMany({
    where: { id: payload.leadId, auditStatus: "PENDING" },
    data: { auditStatus: status },
  });
```

### 5.2 The Discovery Gate
**File**: `apps/api/src/features/audits/audit-join.ts` (lines 49–57)
```typescript
  // 1. GATE: Verify discovery job has finished before evaluating campaign completion
  const discoverJob = await tx.job.findFirst({
    where: { campaignId: payload.campaignId, kind: "DISCOVER" },
    orderBy: { createdAt: "desc" },
  });
  if (!discoverJob || discoverJob.status !== "COMPLETED") {
    console.log(`[JoinBarrier.publishIfReady] ⏳ Discovery job still running; skipping settlement.`);
    return null;
  }
```
*Why this is critical*: If early leads finish crawling within 2 seconds while Google Maps discovery is still paging through search results, this check prevents settling the campaign prematurely.

### 5.3 Single-Winner Campaign Completion & Atomic Settlement
**File**: `apps/api/src/features/audits/audit-join.ts` (lines 59–84)
```typescript
  // 2. Check if all campaign leads have reached terminal status
  const leads = await tx.campaignLead.findMany({
    where: { campaignId: payload.campaignId },
    select: { auditStatus: true },
  });
  const nextCampaign = campaignOutcome(leads.map((l) => l.auditStatus));

  if (nextCampaign) {
    // Atomic status transition guards against race conditions
    const won = await tx.campaign.updateMany({
      where: { id: payload.campaignId, status: { in: ["PROCESSING", "DISCOVERING"] } },
      data: { status: nextCampaign },
    });

    // 3. ATOMIC SHARED SETTLEMENT: Winning worker settles in the exact same transaction
    if (won.count === 1) {
      const creditRepo = new CreditRepository(prisma);
      await creditRepo.settleStage1InTx(tx, {
        organizationId: payload.organizationId,
        campaignId: payload.campaignId,
        runId: discoverJob.id,
      });
    }
  }
});
```

### 5.4 Inside `settleStage1InTx`
**File**: `apps/api/src/features/billing/credit.repository.ts` (lines 240–328)
Executed inside the shared database transaction:
1. **Aggregates usage strictly matching this `runId`**:
   ```sql
   SELECT kind, SUM(quantity) 
   FROM "UsageEvent" 
   WHERE "campaignId" = $1 AND "runId" = $2
   GROUP BY kind;
   ```
2. **Computes exact credits consumed**:
   $$\text{actualCredits} = (\text{mapsLeads} \times 1) + (\text{crawledPages} \times 1) + (\text{psiRuns} \times 2)$$
3. **Locks reservation and account**:
   Finds `CreditReservation` with status `OPEN` for `runId`.
   Pessimistically locks `CreditAccount` with `SELECT ... FOR UPDATE`.
4. **Calculates refund & updates balances**:
   ```typescript
   const refundAmount = reservation.estimated - actualCredits;
   const newBalance = account.balance + refundAmount;
   const newReserved = account.reserved - reservation.estimated;

   await tx.creditAccount.update({
     where: { organizationId },
     data: { balance: newBalance, reserved: newReserved },
   });

   await tx.creditReservation.update({
     where: { id: reservation.id },
     data: { status: "CAPTURED", captured: actualCredits },
   });

   await tx.creditLedger.create({
     data: {
       organizationId,
       kind: "COMMIT",
       amount: -actualCredits,
       balanceAfter: newBalance,
       reason: `Stage 1 settlement for campaign ${campaignId} run ${runId}`,
       reservationId: reservation.id,
     },
   });
   ```
*Guarantee*: The campaign status cannot change to `COMPLETED` without the reservation simultaneously becoming `CAPTURED` and the refund immediately returning to the organization's balance.

---

## 6. Stage 2: Batch AI Opportunity Brief Generation

### 6.1 Triggering Brief Generation
- **HTTP Route**: `POST /api/organizations/:organizationId/campaigns/:campaignId/leads/brief`
- **Payload**: `{ leadIds: string[], batchId?: string, force?: boolean }`
- **Headers**: Optional `Idempotency-Key` or `X-Idempotency-Key`

### 6.2 Batch Identity Resolution
**File**: `apps/api/src/features/campaigns/lead.service.ts` (lines 222–244)
Distinguishes client retries from new intentional runs:
```typescript
let batchId = clientBatchId;
if (!batchId) {
  // Check if any selected leads currently have an ACTIVE in-flight brief batch
  const activeJob = await prisma.job.findFirst({
    where: {
      campaignId,
      leadId: { in: leadIds },
      kind: "INTERPRET",
      status: { in: ["PENDING", "PROCESSING"] },
      batchId: { not: null },
    },
    select: { batchId: true },
  });

  if (activeJob?.batchId) {
    batchId = activeJob.batchId; // Reuse existing batch
  } else {
    batchId = `batch_${randomBytes(8).toString("hex")}`; // New batch
  }
}
```

### 6.3 Filtering Eligible Leads & Batch Reservation
**File**: `apps/api/src/features/campaigns/lead.service.ts` (lines 245–267)
1. Filters leads whose `auditStatus` is completed and `aiStatus` is not already completed (unless `force: true`).
2. Sizes Stage 2 reservation:
   $$\text{estimatedCredits} = \text{eligibleLeads.length} \times 5 \text{ credits}$$
3. Calls `creditService.reserve()`:
   ```typescript
   await this.creditService.reserve({
     organizationId,
     campaignId,
     batchId,
     idempotencyKey: `res:s2:${organizationId}:${campaignId}:batch:${batchId}`,
     estimatedCredits,
   });
   ```

### 6.4 Dispatching Batch Interpret Jobs
**File**: `apps/api/src/features/campaigns/lead.service.ts` (lines 271–293)
For each eligible lead:
1. Creates `Job` (kind: `INTERPRET`, `batchId: batchId`, status: `PENDING`).
2. Dispatches via `dispatcher.dispatchJob(job.id)` to queue `audit.ready`.
3. Updates `campaignLead.aiStatus = "PENDING"`.

---

## 7. Stage 2: AI Interpretation & Batch Settlement

### 7.1 Interpretation Worker Execution
- **Queue**: `audit.ready`
- **Worker**: `InterpretService.execute(payload)`

### 7.2 Evidence Assembly & LLM Synthesis
**File**: `apps/api/src/features/audits/interpret.service.ts` (lines 60–95)
1. Computes 3D Lead Score: Gap Index, Agency Fit Score, and Commercial Viability.
2. Injects structured context to AI provider (Gemini / OpenAI).
3. Generates Opportunity Brief: headline opportunity, suggested service, value proposition, outreach angles, and cold email drafts.
4. **Persists DB Records**:
   - `LeadScore` & `Brief`
   - `CampaignLead.aiStatus = "COMPLETED"`
   - `Job.status = "COMPLETED"`
5. **Records Token Telemetry**:
   **File**: `apps/api/src/features/audits/interpret.repository.ts` (lines 125–147)
   ```typescript
   if (input.tokenUsage?.inputTokens) {
     await this.prisma.usageEvent.create({
       data: {
         organizationId,
         campaignId,
         leadId,
         batchId,
         kind: "LLM_INPUT_TOKEN",
         quantity: input.tokenUsage.inputTokens,
       },
     });
   }
   ```
   *(Stored purely for monitoring and gross margin analysis; does not charge credits)*.

### 7.3 Batch Completion Check
**File**: `apps/api/src/features/audits/interpret.service.ts` (lines 96–120)
At the end of every interpret job:
```typescript
if (payload.batchId) {
  await this.checkBatchCompletion(payload.organizationId, payload.campaignId, payload.batchId);
}

private async checkBatchCompletion(organizationId: string, campaignId: string, batchId: string) {
  const pendingCount = await this.repository.prisma.job.count({
    where: {
      organizationId,
      batchId,
      kind: "INTERPRET",
      status: { in: ["PENDING", "PROCESSING"] },
    },
  });

  if (pendingCount === 0) {
    console.log(`[InterpretService] 🏆 All jobs in batch ${batchId} finished! Settling Stage 2...`);
    const creditRepo = new CreditRepository(this.repository.prisma);
    const creditService = new CreditService(creditRepo);
    await creditService.settleStage2({ organizationId, campaignId, batchId });
  }
}
```

### 7.4 Inside `settleStage2`
**File**: `apps/api/src/features/billing/credit.service.ts` (lines 330–385)
1. Finds `CreditReservation` matching `batchId` with status `OPEN`.
2. Queries the database for completed jobs in this batch:
   ```typescript
   const jobs = await this.repository.prisma.job.findMany({
     where: { batchId: input.batchId, kind: "INTERPRET" },
     select: { leadId: true, status: true },
   });
   ```
3. Counts how many leads actually produced a `Brief` record in the database:
   ```typescript
   const successfulBriefsCount = await this.repository.prisma.brief.count({
     where: { leadId: { in: leadIds } },
   });
   ```
4. **Computes authoritative billable charge**:
   $$\text{actualCredits} = \text{successfulBriefsCount} \times 5 \text{ credits}$$
5. Invokes `commit()`:
   - Debits $5 \text{ credits} \times N$.
   - Returns unused reservation difference ($\text{estimated} - \text{actual}$) to available balance.
   - Marks reservation `CAPTURED`.
   - Appends `kind: "COMMIT"` ledger record.

---

## 8. Failure Recovery & Edge Case Handling

### 8.1 Campaign Cancellation
**File**: `apps/api/src/features/campaigns/campaign.service.ts` (lines 128–147)
When a user cancels an active campaign:
1. `campaign.status` is set to `CANCELLED`.
2. Queries for active reservation tied to the campaign's latest job.
3. Invokes `creditService.release({ reservationId, reason: "Campaign cancelled by user" })`.
4. 100% of held reserved credits are restored to `balance`, and `reserved` drops to 0.

### 8.2 Stale Abandoned Reservation Sweeper
**File**: `apps/api/src/features/billing/credit.service.ts` (lines 390–445)
A background sweeper runs periodically to clean up abandoned reservations (e.g. server crashes, network partition during dispatch):
1. **24-hour Cutoff**:
   Queries reservations with `status: "OPEN"` and `createdAt < now - 24 hours`.
2. **Lease Protection**:
   Before releasing, it checks child jobs:
   ```typescript
   const activeJob = await this.repository.prisma.job.findFirst({
     where: {
       OR: [{ id: res.jobId }, { campaignId: res.campaignId, batchId: res.batchId }],
       status: "PROCESSING",
       lockedAt: { gte: new Date(Date.now() - 120_000) }, // Active 2-min worker lease
     },
   });
   if (activeJob) {
     // Job is actively heartbeating; do NOT release
     continue;
   }
   ```
3. **Safe Release**:
   Orphaned reservations are released, returning credits to the organization.

---

## 9. Comprehensive Ledger State Transition Matrix

The table below demonstrates the exact mathematical transformations of the database records for an organization with an initial balance of **50 credits**:

| Step | Action | Available `balance` | `reserved` | Invariant ($\Sigma = B + R$) | `CreditLedger` Entry Added | `CreditReservation` State |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| **0** | Workspace Signup | `50` | `0` | $50 = 50 + 0$ | `GRANT (+50, balanceAfter: 50)` | None |
| **1** | Purchase Starter Pack | `1550` | `0` | $1550 = 1550 + 0$ | `PURCHASE (+1500, balanceAfter: 1550)` | None |
| **2** | Run 10-lead Campaign | `1440` | `110` | $1550 = 1440 + 110$ | `RESERVE (0, balanceAfter: 1440)` | `OPEN` (est: 110, cap: 0) |
| **3** | Stage 1 Settlement (7 leads, 20 pgs, 7 PSI = 41 credits) | `1509` | `0` | $1509 = 1509 + 0$ | `COMMIT (-41, balanceAfter: 1509)` | `CAPTURED` (est: 110, cap: 41) |
| **4** | Generate Briefs for 5 leads | `1484` | `25` | $1509 = 1484 + 25$ | `RESERVE (0, balanceAfter: 1484)` | `OPEN` (est: 25, cap: 0) |
| **5** | Stage 2 Settlement (4 briefs completed, 1 failed = 20 credits) | `1489` | `0` | $1489 = 1489 + 0$ | `COMMIT (-20, balanceAfter: 1489)` | `CAPTURED` (est: 25, cap: 20) |
| **6** | Exceptional Overage (Est: 20, Actual: 35) | `-15` (Frozen) | `0` | $1489 = -15 + 0$ | `COMMIT (-35, balanceAfter: -15)` | `CAPTURED` (isFrozen: true) |
| **7** | Grant Credits (+100) | `85` (Unfrozen) | `0` | $1589 = 85 + 0$ | `GRANT (+100, balanceAfter: 85)` | (isFrozen: false) |
