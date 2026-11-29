# RoVe AI — Comprehensive Technical Specification: Website Crawl, PageSpeed Audit & AI Brief Pipeline

This document provides an end-to-end technical reference for how **RoVe AI** audits leads using the **Website Crawler** and **Google PageSpeed Insights (PSI)**, synchronizes concurrent audit modules via the database join barrier, calculates deterministic 3D opportunity scores, and synthesizes sales-ready AI outreach briefs.

---

## 1. High-Level Pipeline Architecture

The audit and brief generation lifecycle is split into two asynchronous stages:
1. **Stage 1 (Automated Multi-Worker Audit & Synchronization)**: Triggered upon campaign lead discovery. Dispatches parallel crawl and PSI audit jobs, collects lab performance and crawl evidence, and closes the join barrier.
2. **Stage 2 (On-Demand AI Opportunity Brief & 3D Scoring)**: Triggered selectively via the Prospect Management Workspace. Runs deterministic multidimensional scoring (Gap Index, Agency Fit, Commercial Viability) and synthesizes personalized sales intelligence using Google Gemini (with deterministic fallbacks).

```mermaid
flowchart TD
    subgraph S1["Stage 1: Discovery & Audit Ingestion"]
        A["DiscoveryService.discover()"] --> B["AuditScheduler.schedule()"]
        B --> C{"Check Budget Limits\n& Website Class"}
        C -- "Owned Site & In Budget" --> D["JobDispatcher.dispatchJob()"]
        D -->|CRAWL_QUEUE| E["Worker: CRAWL\n(CrawlService)"]
        D -->|PSI_QUEUE| F["Worker: PSI\n(PsiService)"]
    end

    subgraph S2["Stage 1: Parallel Execution & Join Barrier"]
        E --> G["Fetch Pages & Cheerio DOM Analysis\nStore HTML in Object Storage"]
        F --> H["Google PSI Mobile API\nStore JSON in Object Storage"]
        G --> I["Write TECHNICAL_SEO\n& WEBSITE_EXPERIENCE Audits"]
        H --> J["Write PERFORMANCE Audit\n& AuditFindings"]
        I --> K["Join Barrier: publishIfReady()\n(Postgres Advisory Lock)"]
        J --> K
        K --> L{"All 3 Modules\nCompleted?"}
        L -- "Yes" --> M["Update campaign_lead.auditStatus = COMPLETED\nUpdate campaign.status = COMPLETED"]
        L -- "No" --> N["Wait for Sibling Module"]
    end

    subgraph S3["Stage 2: On-Demand Scoring & AI Brief"]
        O["User / API: POST /leads/brief\n(LeadController.generateBriefs)"] --> P["JobDispatcher.dispatchJob()\n(AUDIT_READY_QUEUE)"]
        P --> Q["Worker: INTERPRET\n(InterpretService)"]
        Q --> R["Compute 3D Lead Score\n(Gap Index + Fit + Viability)"]
        R --> S["Build AiEvidenceContext"]
        S --> T["AiPlugin.generateOpportunityBrief()\n(gemini-3.8-flash)"]
        T -- "Fallback on error" --> U["DeterministicAiProvider"]
        T --> V["Save LeadScore, Brief & aiStatus = COMPLETED"]
        U --> V
    end
```

---

## 2. Phase 1: Audit Scheduling & Outbox Dispatch

### 2.1 Overview & Trigger
When lead discovery finishes (`DiscoveryService.discover` in [`apps/api/src/features/campaigns/discovery.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/discovery.service.ts)), the system immediately invokes `AuditScheduler.schedule(campaignId)`.

### 2.2 Step-by-Step Function Execution
1. **`AuditScheduler.schedule(campaignId: string)`**
   - **File**: [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts)
   - Checks if campaign exists and is not `CANCELLED`.
   - Queries all leads with `auditStatus: "PENDING"` whose associated `business` has `websiteClass: "OWNED_SITE"`.
   - Updates `campaign.status` from `DISCOVERING` to `PROCESSING`.
   - Inspects monthly quota ceilings from `organization.pageFetchLimit` and `organization.lighthouseRunLimit`.
   - Aggregates usage from the `usage_event` table via `used(organizationId, kind)` for the current UTC calendar month.
   - For leads without a valid `websiteUrl`, sets `campaign_lead.auditStatus = "SKIPPED_NO_WEBSITE"`.
   - For leads that exceed the monthly quota ceiling, sets `campaign_lead.auditStatus = "SKIPPED_BUDGET"`.
   - For qualified leads, computes `canonicalAuditUrl(website)` and calls `this.ensureJob(...)` twice: once for `CRAWL` and once for `AUDIT` (PSI).

2. **`AuditScheduler.ensureJob(campaignId, organizationId, leadId, kind)`**
   - **File**: [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts)
   - Checks if a `Job` record already exists for `(campaignId, leadId, kind)`.
   - If not found, creates a new `Job` row with `status: "PENDING"`.
   - Calls `JobDispatcher.dispatchJob(job.id)`.

3. **`JobDispatcher.dispatchJob(jobId: string)`**
   - **File**: [`apps/api/src/features/jobs/job-dispatcher.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/jobs/job-dispatcher.ts)
   - Acquires an expiring atomic lease lock on the `job` row (`dispatchLockedAt = now`, `dispatchLockedBy = uuid`, `dispatchAttempts += 1`).
   - Resolves target queue and payload based on `job.kind`:
     - `CRAWL` $\to$ Queue: `audit.crawl` (`CRAWL_QUEUE`), Singleton key: `crawl:<leadId>`
     - `AUDIT` $\to$ Queue: `audit.psi` (`PSI_QUEUE`), Singleton key: `psi:<leadId>`
     - `INTERPRET` $\to$ Queue: `audit.ready` (`AUDIT_READY_QUEUE`), Singleton key: `interpret:<leadId>`
   - Calls `queue.publish(queueName, payload, { singletonKey })`.
   - St鰓mps `queueJobId = messageId` and `dispatchedAt = new Date()`.
   - Clears dispatch locks (`dispatchLockedAt = null`, `dispatchLockedBy = null`). Note that worker status remains `PENDING` until the worker itself claims the job.

### 2.3 Files Involved
- [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts)
- [`apps/api/src/features/jobs/job-dispatcher.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/jobs/job-dispatcher.ts)
- [`apps/api/src/features/audits/budget.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/budget.ts)
- [`apps/api/src/features/audits/url.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/url.ts)
- [`apps/api/src/plugins/queue/queue.types.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/queue/queue.types.ts)

### 2.4 Database Tables & Fields Updated
| Table | Operation | Updated Fields & Conditions |
| :--- | :--- | :--- |
| `campaign` | `UPDATE` | `status = "PROCESSING"` where `id = campaignId` and `status = "DISCOVERING"` |
| `campaign_lead` | `UPDATE` | `auditStatus = "SKIPPED_NO_WEBSITE"` or `"SKIPPED_BUDGET"` if disqualified |
| `job` | `INSERT` / `UPDATE` | `id`, `campaignId`, `organizationId`, `leadId`, `kind` (`"CRAWL"` / `"AUDIT"`), `status = "PENDING"`, `dispatchLockedAt`, `dispatchLockedBy`, `dispatchAttempts`, `dispatchedAt`, `queueJobId` |
| `usage_event` | `SELECT (Aggregate)` | Aggregates `_sum.quantity` for `kind IN ('WEBSITE_PAGE', 'LIGHTHOUSE_RUN')` since start of UTC month |

---

## 3. Phase 2: The Website Crawler Worker

### 3.1 Overview & Responsibilities
The Crawler Worker is an independent service responsible for:
- Fetching and parsing `robots.txt` and `sitemap.xml`.
- Crawling up to `CRAWL_MAX_PAGES` (default 8) within the same registrable domain.
- Extracting technical DOM structures via `cheerio` (headings, meta descriptions, image alt tags, CTAs, phone numbers, contact forms, tech stacks).
- Uploading raw HTML pages to Object Storage (`LocalObjectStorage` or `GcsObjectStorage`).
- Persisting structured `WebsiteSnapshot` and `SnapshotPage` records.
- Evaluating two audit modules: `TECHNICAL_SEO` and `WEBSITE_EXPERIENCE`.
- Writing findings to `audit_finding` and logging execution to `audit_attempt`.
- Triggering the join barrier.

### 3.2 Step-by-Step Function Execution
1. **Worker Entrypoint**:
   - **File**: [`apps/api/src/entries/crawl.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/entries/crawl.ts) $\to$ `runRole("crawl")`
   - Subscribes to queue `audit.crawl` (`CRAWL_QUEUE`).
   - On message arrival, delegates to `CrawlService.run(payload, meta)`.

2. **Job Lease Claim**:
   - Calls `CrawlRepository.claimJob(jobId, timeoutMs)` (`apps/api/src/features/jobs/job-lock.ts`).
   - Atomically updates `job.status = "PROCESSING"`, increments `attemptCount`, and sets `lockedAt = now`.

3. **Snapshot Cache Check (`reuseRecent`)**:
   - Calls `CrawlRepository.findRecentSnapshot(orgId, businessId, 24h)`.
   - If a snapshot was generated within the last 24 hours, the worker skips HTTP crawling, loads cached HTML from object storage, and directly executes analysis.

4. **Public URL & SSRF Validation**:
   - `parseHttpUrl(payload.url)` (`apps/api/src/plugins/fetch/ssrf.ts`) guards against private IP ranges, loopback, and malformed protocols.
   - If invalid, calls `failModules(payload, "BLOCKED", "website url is not public http(s)")`.

5. **`robots.txt` & Homepage Fetch**:
   - Reads `robots.txt` from origin. If disallowed, marks modules as `SKIPPED_BY_ROBOTS`.
   - Fetches homepage via `PageFetcher.fetch(url)` (`apps/api/src/plugins/fetch/http-fetch.ts`).
   - Catches SSRF blocks (`BLOCKED`) or connection timeouts (`UNREACHABLE`).

6. **Link Discovery & Multi-Page Crawl**:
   - Fetches `sitemap.xml` if permitted.
   - Calls `selectCrawlUrls({ homepage, homeHtml, sitemapXml, maxPages })` ([`apps/api/src/features/audits/analyzers.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/analyzers.ts)) to select high-priority routes (e.g. `/services`, `/contact`, `/about`).
   - Crawls each route up to `maxPages`, accumulating raw buffers.

7. **Page Inspection & Tech Stack Detection**:
   - Calls `inspectPage(url, httpStatus, body, contentType)` for each document:
     - Extracts title, meta description, canonical URL, robots meta.
     - Extracts `h1` and `h2` headings.
     - Strips scripts/styles to compute visible text size.
     - Checks total images and counts images missing `alt` attributes.
     - Searches for `tel:`, `mailto:`, and `<form>` tags.
     - Detects CTAs via regex `/\b(contact|book|call|quote|schedule|appointment|get started|request)\b/i`.
     - Detects tech stack signatures (WordPress, Shopify, Next.js, Google Tag Manager, Webflow, etc.).
   - Computes deterministic SHA-256 content hash across all crawled documents via `contentHash(...)`.

8. **Object Storage Upload & Snapshot Persistence**:
   - Calls `CrawlRepository.createSnapshot(...)` to persist the root `website_snapshot` record.
   - For each crawled document, uploads raw HTML to object storage:
     - Object key: `org/${orgId}/snapshots/${snapshotId}/${sha256(url).slice(0, 16)}.html`
   - Persists a `snapshot_page` record linked to `stored_file`.

9. **Rule-Based Evidence Analysis & Scoring**:
   - Calls `analyzePages(pages)` ([`apps/api/src/features/audits/analyzers.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/analyzers.ts)):
     - **`TECHNICAL_SEO` Findings**: `BROKEN_INTERNAL_LINK`, `MISSING_TITLE`, `MISSING_META_DESCRIPTION`, `MISSING_H1`, `MULTIPLE_H1`, `MISSING_ALT`, `MISSING_CANONICAL`, `ROBOTS_NOINDEX`.
     - **`WEBSITE_EXPERIENCE` Findings**: `NO_TEL_LINK`, `NO_MAILTO`, `NO_CONTACT_FORM`, `NO_CONTACT_PAGE`, `NO_CLEAR_CTA`.
   - Computes integer score (0–100) via `scoreFromFindings(...)` deducting severity penalties (`INFO`: 0, `LOW`: 3, `MEDIUM`: 8, `HIGH`: 15, `CRITICAL`: 25).

10. **Canonical Database Write (`replaceAudit`)**:
    - **File**: [`apps/api/src/features/audits/audit-write.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-write.ts)
    - Logs execution attempt in `audit_attempt` table.
    - Upserts `technical_audit` for `TECHNICAL_SEO` and `WEBSITE_EXPERIENCE`.
    - Overwrites `audit_finding` rows associated with each audit ID.
    - Records usage event: `usage_event.create({ kind: "WEBSITE_PAGE", quantity: documents.length })`.

11. **Join Notification & Completion**:
    - Calls `CrawlRepository.publishIfReady(...)` $\to$ triggers `audit-join.ts`.
    - Calls `CrawlRepository.finishJob(payload.jobId, "COMPLETED")`.

### 3.3 Files Involved
- [`apps/api/src/entries/crawl.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/entries/crawl.ts)
- [`apps/api/src/features/audits/crawl.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.service.ts)
- [`apps/api/src/features/audits/crawl.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.repository.ts)
- [`apps/api/src/features/audits/analyzers.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/analyzers.ts)
- [`apps/api/src/features/audits/audit-write.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-write.ts)
- [`apps/api/src/plugins/fetch/http-fetch.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/fetch/http-fetch.ts)
- [`apps/api/src/plugins/fetch/robots.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/fetch/robots.ts)
- [`apps/api/src/plugins/fetch/ssrf.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/fetch/ssrf.ts)
- [`apps/api/src/plugins/storage/local-storage.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/storage/local-storage.plugin.ts) / [`gcs-storage.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/storage/gcs-storage.plugin.ts)

### 3.4 Database Tables & Fields Updated
| Table | Operation | Updated Fields & Description |
| :--- | :--- | :--- |
| `job` | `UPDATE` | `status = "PROCESSING"`, `attemptCount += 1`, `lockedAt`, `finishedAt`, `status = "COMPLETED"` |
| `website_snapshot` | `INSERT` | `id`, `organizationId`, `businessId`, `fetchedUrl`, `finalUrl`, `httpStatus`, `contentHash`, `pageCount`, `robotsOutcome`, `title`, `headings`, `techStack`, `rawTextSize` |
| `stored_file` | `INSERT` | Records HTML file metadata (`bucket`, `objectKey`, `sizeBytes`, `checksum`, `kind: "SNAPSHOT_PAGE"`) |
| `snapshot_page` | `INSERT` | `snapshotId`, `url`, `httpStatus`, `role`, `htmlFileId`, `extracted` |
| `audit_attempt` | `INSERT` | Records immutable log for modules `TECHNICAL_SEO` and `WEBSITE_EXPERIENCE` (`attemptNumber`, `status`, `score`, `observedAt`) |
| `technical_audit` | `UPSERT` | Stored under `jobId_module`: `organizationId`, `leadId`, `snapshotId`, `module`, `status`, `score`, `toolName: "cheerio"`, `observedAt` |
| `audit_finding` | `INSERT` | Persists findings (`auditId`, `code`, `kind: "FINDING"`, `severity`, `source: "CRAWL"`, `confidence`, `message`, `evidence`) |
| `usage_event` | `INSERT` | `organizationId`, `campaignId`, `kind: "WEBSITE_PAGE"`, `quantity = crawledPageCount` |

---

## 4. Phase 3: The Google PageSpeed Insights (PSI) Worker

### 4.1 Overview & Responsibilities
The PSI Worker executes mobile lab audits using the official Google PageSpeed Insights v5 API:
- Calls `runPagespeed` with `strategy=mobile&category=performance&category=seo`.
- Stores raw Google Lighthouse JSON output in Object Storage.
- Parses Core Web Vitals (`lcp_ms`, `cls`, `inp_ms`, `tbt_ms`) and Lighthouse performance scores.
- Generates normalized lab findings (`SLOW_LCP`, `HIGH_CLS`, `SLOW_INP`, `LOW_PERFORMANCE_SCORE`).
- Writes the `PERFORMANCE` audit record and logs attempts.
- Triggers the join barrier.

### 4.2 Step-by-Step Function Execution
1. **Worker Entrypoint**:
   - **File**: [`apps/api/src/entries/psi.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/entries/psi.ts) $\to$ `runRole("psi")`
   - Subscribes to queue `audit.psi` (`PSI_QUEUE`).
   - Delegates to `PsiService.run(payload, meta)`.

2. **Job Lease Claim**:
   - Calls `PsiRepository.claimJob(payload.jobId, this.jobTimeoutMs)`.

3. **Daily Cache Check (`reuseToday`)**:
   - Calls `PsiRepository.findRecentAudit(...)` to check if a valid mobile performance audit already exists for this lead today.
   - If present, duplicates the verified findings and metrics to the current job without expending API quota.

4. **Google PSI API Invocation**:
   - **File**: [`apps/api/src/plugins/pagespeed/pagespeed.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/pagespeed/pagespeed.plugin.ts)
   - Invokes `PagespeedPlugin.runMobile(url)`:
     - Target: `https://www.googleapis.com/pagespeedonline/v5/runPagespeed`
     - Params: `url`, `strategy=mobile`, `key=PAGESPEED_API_KEY`, `category=performance`, `category=seo`.
     - Handles HTTP 429 quota errors by throwing `PagespeedQuotaError`.
     - Handles HTTP 400 Lighthouse failures (e.g., DNS error, target offline) by throwing `PagespeedUnreachableError`, which marks the module `UNREACHABLE` without retrying.

5. **Raw JSON Storage**:
   - Stores raw JSON report in Object Storage:
     - Object key: `org/${payload.organizationId}/pagespeed/${payload.jobId}.json`
   - Calls `PsiRepository.createStoredPsiFile(...)` to create a `stored_file` entry.

6. **Report Parsing & Metric Extraction**:
   - **File**: [`apps/api/src/plugins/pagespeed/parse-report.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/pagespeed/parse-report.ts)
   - Extracts numeric values from Lighthouse audit definitions:
     - `lighthouse_performance`: integer 0–100 (`categories.performance.score * 100`).
     - `lcp_ms`: `audits["largest-contentful-paint"].numericValue`.
     - `cls`: `audits["cumulative-layout-shift"].numericValue`.
     - `inp_ms`: `audits["interaction-to-next-paint"].numericValue`.
     - `tbt_ms`: `audits["total-blocking-time"].numericValue`.
   - Generates normalized findings based on Core Web Vitals thresholds:
     - `SLOW_LCP`: when LCP > 2,500ms (`HIGH` if > 4,000ms).
     - `HIGH_CLS`: when CLS > 0.1 (`HIGH` if > 0.25).
     - `SLOW_INP`: when INP > 200ms (`HIGH` if > 500ms).
     - `LOW_PERFORMANCE_SCORE`: when overall score < 90 (`HIGH` if < 50).

7. **Canonical Database Write (`replaceAudit`)**:
   - Upserts `technical_audit` for module `PERFORMANCE`.
   - Sets `metrics = { lighthouse_performance, lcp_ms, cls, inp_ms, tbt_ms, rawObjectKey }`.
   - Inserts generated findings into `audit_finding`.
   - Logs entry in `audit_attempt`.
   - Records usage event: `usage_event.create({ kind: "LIGHTHOUSE_RUN", quantity: 1 })`.

8. **Join Notification & Completion**:
   - Calls `PsiRepository.publishIfReady(...)` $\to$ triggers `audit-join.ts`.
   - Calls `PsiRepository.finishJob(payload.jobId, "COMPLETED")`.

### 4.3 Files Involved
- [`apps/api/src/entries/psi.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/entries/psi.ts)
- [`apps/api/src/features/audits/psi.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.service.ts)
- [`apps/api/src/features/audits/psi.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.repository.ts)
- [`apps/api/src/plugins/pagespeed/pagespeed.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/pagespeed/pagespeed.plugin.ts)
- [`apps/api/src/plugins/pagespeed/parse-report.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/pagespeed/parse-report.ts)
- [`apps/api/src/features/audits/audit-write.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-write.ts)

### 4.4 Database Tables & Fields Updated
| Table | Operation | Updated Fields & Description |
| :--- | :--- | :--- |
| `job` | `UPDATE` | `status = "PROCESSING"`, `attemptCount += 1`, `finishedAt`, `status = "COMPLETED"` |
| `stored_file` | `INSERT` | Records raw PSI report file metadata (`bucket`, `objectKey`, `sizeBytes`, `checksum`, `kind: "OTHER"`) |
| `audit_attempt` | `INSERT` | Records execution log for module `PERFORMANCE` (`status`, `score`, `observedAt`) |
| `technical_audit` | `UPSERT` | `module = "PERFORMANCE"`, `score`, `metrics = { ... }`, `toolName = "pagespeed-insights"`, `deviceProfile = "mobile"` |
| `audit_finding` | `INSERT` | Persists PSI findings (`code`, `severity`, `source: "LAB"`, `confidence: 0.99`, `evidence: { metric, value }`) |
| `usage_event` | `INSERT` | `organizationId`, `campaignId`, `kind: "LIGHTHOUSE_RUN"`, `quantity = 1` |

---

## 5. Phase 4: Join Barrier & Module Synchronization

### 5.1 Overview & Race Condition Prevention
The Crawler and PSI workers run asynchronously on separate containers and machines. Because `TECHNICAL_SEO`, `WEBSITE_EXPERIENCE`, and `PERFORMANCE` must all be collected before a lead is considered fully audited, a database-level join barrier synchronizes their completion.

To avoid race conditions when both workers finish at the exact same millisecond, the join barrier uses a **Postgres transactional advisory lock** scoped to the `leadId`.

### 5.2 Step-by-Step Function Execution
1. **`publishIfReady(prisma, payload)`**:
   - **File**: [`apps/api/src/features/audits/audit-join.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-join.ts)
   - Executes inside a Prisma transaction `prisma.$transaction(async (tx) => { ... })`.
   - Acquires advisory lock:
     ```sql
     SELECT pg_advisory_xact_lock(hashtextextended(leadId, 0::bigint));
     ```
   - Queries `technical_audit` for the lead matching `REQUIRED_MODULES`:
     ```ts
     const REQUIRED_MODULES = ["TECHNICAL_SEO", "WEBSITE_EXPERIENCE", "PERFORMANCE"];
     ```
   - Deduplicates multiple runs to select the latest status for each module.

2. **Terminal State Evaluation**:
   - **File**: [`apps/api/src/features/audits/join.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/join.ts) $\to$ `leadAuditStatus(modules)`:
   - Valid terminal states: `COMPLETED`, `SKIPPED_BY_ROBOTS`, `SKIPPED_NO_WEBSITE`, `SKIPPED_BUDGET`, `UNREACHABLE`, `BLOCKED`, `FAILED`.
   - **Barrier Check**: If any of the 3 required modules has not arrived yet or is not in a terminal state, `leadAuditStatus` returns `null`. The worker exits the transaction and lock cleanly without modifying lead status.

3. **Lead & Campaign Status Promotion**:
   - If all 3 modules have arrived in terminal states:
     - Computes combined lead status:
       - Returns `BLOCKED` if any module was blocked.
       - Returns `UNREACHABLE` if any module was unreachable.
       - Returns `FAILED` if any module failed.
       - Otherwise, returns `COMPLETED`.
     - Updates `campaign_lead.auditStatus` from `PENDING` to the resolved status (`COMPLETED`).
   - Checks all sibling leads in the campaign:
     - If all leads have reached terminal `auditStatus`, updates `campaign.status` to `COMPLETED` (or `PARTIALLY_COMPLETED` if any lead failed).

### 5.3 Files Involved
- [`apps/api/src/features/audits/audit-join.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-join.ts)
- [`apps/api/src/features/audits/join.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/join.ts)

### 5.4 Database Tables & Fields Updated
| Table | Operation | Updated Fields & Conditions |
| :--- | :--- | :--- |
| `pg_advisory_xact_lock` | `EXECUTE` | Hashes `leadId` to take mutual exclusion lock for the duration of transaction |
| `technical_audit` | `SELECT` | Queries `module` and `status` for `leadId` where `module IN ('TECHNICAL_SEO', 'WEBSITE_EXPERIENCE', 'PERFORMANCE')` |
| `campaign_lead` | `UPDATE` | `auditStatus = "COMPLETED"` (or `FAILED` / `UNREACHABLE` / `BLOCKED`) where `id = leadId AND auditStatus = 'PENDING'` |
| `campaign` | `UPDATE` | `status = "COMPLETED"` (or `"PARTIALLY_COMPLETED"`) where `id = campaignId AND status IN ('PROCESSING', 'DISCOVERING')` |

---

## 6. Phase 5: AI Opportunity Brief Generation (Interpret Worker)

### 6.1 Overview & Triggering
Unlike the crawl and PSI audits (which run automatically in Stage 1), **AI Opportunity Brief generation is decoupled and runs on demand**. This eliminates LLM token waste on unqualified leads while giving sales teams instant control to generate intelligence for individual prospects or bulk selections.

- **Trigger Paths**:
  - Web UI: Clicking "Generate Brief" on a single lead or batch selecting leads in the Prospect Management Workspace.
  - Endpoint: `POST /api/v1/campaigns/:campaignId/leads/brief` or `POST /api/v1/campaigns/:campaignId/leads/:leadId/brief`.
- **Controller & Service**:
  - `LeadController.generateBriefs` ([`apps/api/src/features/campaigns/lead.controller.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.controller.ts))
  - `LeadService.generateBriefs` ([`apps/api/src/features/campaigns/lead.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.service.ts))
  - Creates or finds a `Job` with `kind: "INTERPRET"`.
  - Dispatches job via `JobDispatcher.dispatchJob(job.id)` to `AUDIT_READY_QUEUE` (`audit.ready`).
  - Sets `campaign_lead.aiStatus = "PENDING"`.

### 6.2 Step-by-Step Function Execution
1. **Worker Entrypoint**:
   - **File**: [`apps/api/src/entries/interpret.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/entries/interpret.ts) $\to$ `runRole("interpret")`
   - Subscribes to queue `audit.ready` (`AUDIT_READY_QUEUE`).
   - Delegates to `InterpretService.run(payload, meta)`.

2. **Job Lease Claim**:
   - Calls `InterpretRepository.claimJob(payload.jobId, 120_000)`.

3. **Evidence & Context Assembly**:
   - `InterpretRepository.findLeadForInterpret(leadId)`: loads `CampaignLead`, `Business`, `Campaign`, `TechnicalAudit[]`, and `AuditFinding[]`.
   - `InterpretRepository.findLatestSnapshot(...)`: loads the latest `WebsiteSnapshot` (tech stack, headings, extracted forms/CTAs).
   - `InterpretRepository.findActiveServiceOffers(organizationId)`: loads the agency's active service catalog from `service_offer`.
   - `InterpretRepository.findLatestAuditAttempts(leadId)`: loads historical attempt logs to evaluate evidence freshness.

4. **Deterministic 3D Lead Scoring**:
   - **File**: [`apps/api/src/features/audits/scoring/lead-scoring.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/lead-scoring.ts) $\to$ `computeLeadScoreBreakdown(...)`:
   - Calculates 3 distinct scoring dimensions:
     1. **`calculateGapIndex`** ([`gap-index.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/gap-index.ts)): Evaluates verified technical gaps and Lighthouse speed. Combines performance score penalties, Core Web Vitals thresholds (LCP > 2.5s, CLS > 0.1), and missing website conversion structures (forms, tel links, meta tags). Output: 0–100.
     2. **`calculateCommercialViability`** ([`commercial-viability.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/commercial-viability.ts)): Evaluates business commercial activity from Google Maps reviews and ratings. High ratings ($\ge 4.0$) and significant review volume ($\ge 50$) establish strong purchasing capacity.
     3. **`calculateAgencyFitScore`** ([`agency-fit.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/agency-fit.ts)): Matches the agency's configured `ServiceOffer` tags against the detected technical issues and business profile.
   - **Renormalized Composite Priority Rank**:
     $$\text{weightedSum} = (\text{gapIndex} \times 0.50) + (\text{viability} \times 0.30) + (\text{fitScore} \times 0.20)$$
     $$\text{priorityRank} = \text{round}\left(\frac{\text{weightedSum}}{\text{availableWeights}}\right) \in [0, 100]$$
   - Resolves `evidenceFreshness`: `FRESH`, `DEGRADED`, `STALE`, or `UNAUDITED`.

5. **AI Evidence Context Formulation**:
   - `InterpretService.buildEvidenceContext(...)` compiles an immutable JSON context object containing:
     - Business name, city, niche, target service.
     - Google rating and review count.
     - Website class and tech stack (e.g. `["wordpress", "google-tag-manager"]`).
     - Lighthouse mobile performance score, LCP in ms, CLS score.
     - All verified human-readable finding messages.
     - Deterministic 3D score breakdown.

6. **Opportunity Brief Synthesis via Gemini**:
   - **File**: [`apps/api/src/plugins/ai/ai.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/ai.plugin.ts) $\to$ [`gemini.provider.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/gemini.provider.ts)
   - Invokes Google Gemini API with model **`gemini-3.8-flash`**:
     - Endpoint: `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${API_KEY}`
     - Uses structured JSON generation (`responseMimeType: "application/json"`, `temperature: 0.2`).
     - Uses prompt from [`apps/api/src/plugins/ai/prompt.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/prompt.ts) demanding strict adherence to real metrics (no hallucinations).
   - Validates response using Zod schema `BriefDataSchema` ([`apps/api/src/plugins/ai/ai.types.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/ai.types.ts)):
     ```ts
     {
       headlineOpportunity: string;
       suggestedService: string;
       confidence: "HIGH" | "MEDIUM" | "LOW";
       valueProposition: string;
       outreachAngle: string;
       coldEmailDraft: string;
       callScriptDraft: string;
       keyFindings: string[];
     }
     ```
   - **Deterministic Fallback**: If Gemini times out, returns HTTP error, or is unconfigured, `AiPlugin` catches the error and executes `DeterministicAiProvider.generateBrief(ctx)` ([`apps/api/src/plugins/ai/deterministic.provider.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/deterministic.provider.ts)), guaranteeing that brief generation never blocks the pipeline.

7. **Database Persistence**:
   - **File**: [`apps/api/src/features/audits/interpret.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.repository.ts) $\to$ `saveInterpretation(...)`:
   - Runs in a single atomic transaction:
     1. **`persistLeadScore`**: Upserts `lead_score` with `total = priorityRank`, `evidenceScore = gapIndex`, `fitScore = agencyFitScore`, `relevanceScore = commercialViability`, `confidence`, and the complete JSON breakdown.
     2. **`brief.upsert`**: Creates or updates `brief` record storing headline, suggested service, value proposition, cold email, call script, key findings, and `modelName`. Sets `aiStatus = "COMPLETED"`, `status = "DRAFT"`.
     3. **`campaign_lead.update`**: Sets `opportunityScore = priorityRank` and `aiStatus = "COMPLETED"`.
     4. **`usage_event.create`**: Records token usage events for `LLM_INPUT_TOKEN` and `LLM_OUTPUT_TOKEN`.
   - Finishes job via `finishJob(payload.jobId, "COMPLETED")`.

### 6.3 Files Involved
- [`apps/api/src/features/campaigns/campaign.routes.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.routes.ts)
- [`apps/api/src/features/campaigns/lead.controller.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.controller.ts)
- [`apps/api/src/features/campaigns/lead.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.service.ts)
- [`apps/api/src/entries/interpret.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/entries/interpret.ts)
- [`apps/api/src/features/audits/interpret.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.service.ts)
- [`apps/api/src/features/audits/interpret.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.repository.ts)
- [`apps/api/src/features/audits/scoring/lead-scoring.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/lead-scoring.ts)
- [`apps/api/src/features/audits/scoring/gap-index.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/gap-index.ts)
- [`apps/api/src/features/audits/scoring/commercial-viability.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/commercial-viability.ts)
- [`apps/api/src/features/audits/scoring/agency-fit.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/scoring/agency-fit.ts)
- [`apps/api/src/plugins/ai/ai.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/ai.plugin.ts)
- [`apps/api/src/plugins/ai/gemini.provider.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/gemini.provider.ts)
- [`apps/api/src/plugins/ai/deterministic.provider.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/deterministic.provider.ts)
- [`apps/api/src/plugins/ai/prompt.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/prompt.ts)
- [`apps/api/src/plugins/ai/ai.types.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/ai/ai.types.ts)

### 6.4 Database Tables & Fields Updated
| Table | Operation | Updated Fields & Description |
| :--- | :--- | :--- |
| `job` | `INSERT` / `UPDATE` | `kind = "INTERPRET"`, `status` (`PENDING` $\to$ `PROCESSING` $\to$ `COMPLETED`), `finishedAt` |
| `campaign_lead` | `UPDATE` | `aiStatus = "PENDING"` (at dispatch) $\to$ `aiStatus = "COMPLETED"`, `opportunityScore = priorityRank` (at finish) |
| `lead_score` | `UPSERT` | `leadId`, `total`, `evidenceScore`, `fitScore`, `relevanceScore`, `confidence`, `breakdown`, `computedAt` |
| `brief` | `UPSERT` | `leadId`, `organizationId`, `status = "DRAFT"`, `aiStatus = "COMPLETED"`, `headlineOpportunity`, `suggestedService`, `confidence`, `valueProposition`, `outreachAngle`, `coldEmailDraft`, `callScriptDraft`, `content`, `modelName` |
| `usage_event` | `INSERT` | `organizationId`, `campaignId`, `kind: "LLM_INPUT_TOKEN"`, `quantity = inputTokens`<br>`organizationId`, `campaignId`, `kind: "LLM_OUTPUT_TOKEN"`, `quantity = outputTokens` |

---

## 7. Complete Database Schema Cross-Reference Matrix

| Table Name | Entity / Role | Primary Key | Foreign Keys / Relations | State Transitions & Critical Columns |
| :--- | :--- | :--- | :--- | :--- |
| `job` | Outbox task lifecycle & lease coordinator | `id` (cuid) | `campaignId` $\to$ `campaign.id`<br>`leadId` $\to$ `campaign_lead.id`<br>`organizationId` $\to$ `organization.id` | `status`: `PENDING` $\to$ `PROCESSING` $\to$ `COMPLETED` / `FAILED`<br>`kind`: `DISCOVER`, `CRAWL`, `AUDIT`, `INTERPRET`<br>`dispatchLockedAt`, `dispatchLockedBy`, `dispatchedAt` |
| `campaign_lead` | Junction connecting lead business to campaign | `id` (cuid) | `campaignId` $\to$ `campaign.id`<br>`businessId` $\to$ `business.id` | `auditStatus`: `PENDING` $\to$ `COMPLETED` / `SKIPPED_*` / `UNREACHABLE` / `FAILED`<br>`aiStatus`: `SKIPPED_GATE` $\to$ `PENDING` $\to$ `COMPLETED`<br>`opportunityScore`: denormalized priority rank (0–100) |
| `website_snapshot` | Crawl artifact container for a domain | `id` (cuid) | `businessId` $\to$ `business.id` | Unique on `(organizationId, businessId, contentHash)`. Stores `title`, `headings`, `techStack`, `pageCount`, `robotsOutcome`. |
| `snapshot_page` | Individual HTML page inside a snapshot | `id` (cuid) | `snapshotId` $\to$ `website_snapshot.id`<br>`htmlFileId` $\to$ `stored_file.id` | Stores `url`, `role` (`home`, `services`, `contact`), `extracted` structure. |
| `stored_file` | Object Storage pointer (GCS / Local) | `id` (cuid) | `organizationId` $\to$ `organization.id` | Unique on `(bucket, objectKey)`. Stores `contentType`, `sizeBytes`, `checksum`. |
| `technical_audit` | Canonical module audit evaluation | `id` (cuid) | `leadId` $\to$ `campaign_lead.id`<br>`jobId` $\to$ `job.id`<br>`snapshotId` $\to$ `website_snapshot.id` | Unique on `(jobId, module)`.<br>`module`: `TECHNICAL_SEO`, `WEBSITE_EXPERIENCE`, `PERFORMANCE`<br>`status`: `PENDING` $\to$ `COMPLETED`<br>`score`: 0–100 sub-score<br>`metrics`: raw JSON metrics |
| `audit_finding` | Discrete normalized technical evidence | `id` (cuid) | `auditId` $\to$ `technical_audit.id` | `code`: e.g. `SLOW_LCP`, `HIGH_CLS`, `MISSING_TITLE`<br>`severity`: `INFO`, `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`<br>`source`: `CRAWL`, `LAB`, `FIELD` |
| `audit_attempt` | Immutable audit worker execution history log | `id` (cuid) | `leadId` $\to$ `campaign_lead.id`<br>`jobId` $\to$ `job.id` | Records every attempt number, failure reasons, and timestamps to prevent stale updates. |
| `lead_score` | 3D lead score calculation record | `id` (cuid) | `leadId` $\to$ `campaign_lead.id` (1:1) | `total`: priority rank (0–100)<br>`evidenceScore`: Gap Index<br>`fitScore`: Agency Fit Score<br>`relevanceScore`: Commercial Viability<br>`breakdown`: JSON detailing dimension calculations |
| `brief` | Sales-ready AI Opportunity Brief | `id` (cuid) | `leadId` $\to$ `campaign_lead.id` (1:1)<br>`pdfFileId` $\to$ `stored_file.id` | `status`: `DRAFT` / `APPROVED` / `ARCHIVED`<br>`aiStatus`: `PENDING` $\to$ `COMPLETED`<br>`headlineOpportunity`, `suggestedService`, `confidence`, `valueProposition`, `outreachAngle`, `coldEmailDraft`, `callScriptDraft`, `content` |
| `usage_event` | Metered billable usage events | `id` (cuid) | `organizationId` $\to$ `organization.id`<br>`campaignId` $\to$ `campaign.id` | `kind`: `WEBSITE_PAGE`, `LIGHTHOUSE_RUN`, `LLM_INPUT_TOKEN`, `LLM_OUTPUT_TOKEN`<br>`quantity`: unit count consumed |
| `service_offer` | Agency service offerings catalog | `id` (cuid) | `organizationId` $\to$ `organization.id` | `name`, `codes` (`Array<string>`), `active: boolean` |

