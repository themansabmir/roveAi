# RoVe AI — Database Architecture, Entity Relationships, Query Map & Storage Reuse Specification

This technical specification details the database architecture of **RoVe AI**, focusing on the core entity distinctions between `Campaign`, `Business`, `BusinessIdentity`, and `CampaignLead`, the relational diagram across all primary entities, an exhaustive audit of where each table is queried (including exact functions, file paths, and line numbers), and how stored records in object storage and PostgreSQL are cached and reused to prevent redundant network and API requests.

---

## 1. Core Entity Distinctions: `Campaign` vs `Business` vs `BusinessIdentity` vs `CampaignLead`

A frequent source of confusion in SaaS architectures is distinguishing between real-world business entities, search query batches, identity alias indexes, and sales pipeline prospect records. The following breakdown defines their distinct boundaries:

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                   Organization                                         │
│                               (Multi-Tenant Tenant)                                    │
└──────┬──────────────────────────────────────────────────────────────────────────┬──────┘
       │ 1:N                                                                      │ 1:N
       ▼                                                                          ▼
┌──────────────┐                                                          ┌──────────────┐
│   Campaign   │ (Search Batch / Exploration Query)                       │   Business   │ (Canonical Real-World Entity)
│              │ e.g. "Dental Clinics in South Delhi"                     │              │ e.g. "Dermalife Clinic"
└──────┬───────┘                                                          └──────┬───────┘
       │                                                                         │
       │ 1:N                                                                     │ 1:N
       │                                                                  ┌──────┴──────────────┐
       │                                                                  ▼                     ▼
       │                                                         ┌──────────────────┐  ┌──────────────────┐
       │                                                         │ BusinessIdentity │  │ WebsiteSnapshot  │
       │                                                         │ (Alias / Anchor) │  │ (Crawl Cache)    │
       │                                                         └──────────────────┘  └──────────────────┘
       │                                                                         ▲
       │                                                                         │ 1:N
       └───────────────────────────────┬─────────────────────────────────────────┘
                                       ▼ (Junction: campaignId + businessId)
                              ┌──────────────────┐
                              │   CampaignLead   │ (Prospect State in Specific Campaign)
                              │                  │ - auditStatus (PENDING/COMPLETED)
                              │                  │ - aiStatus (SKIPPED_GATE/PENDING/COMPLETED)
                              │                  │ - prospectStatus (NEW/QUALIFIED/CONTACTED)
                              │                  │ - opportunityScore (0-100)
                              │                  │ - notes, savedAt, tags
                              └──────────────────┘
```

### 1.1 Detailed Entity Comparison Table

| Attribute / Question | `Campaign` | `Business` | `BusinessIdentity` | `CampaignLead` |
| :--- | :--- | :--- | :--- | :--- |
| **Prisma Model** | `model Campaign` | `model Business` | `model BusinessIdentity` | `model CampaignLead` |
| **Physical Table** | `campaign` | `business` | `business_identity` | `campaign_lead` |
| **Primary Conceptual Role** | **Search / Discovery Container** | **Canonical Entity Profile** | **Multi-Key Identity Index** | **Pipeline State Junction** |
| **What does one row represent?** | One research run or query batch executed by an agency (e.g. niche: `"Clinics"`, city: `"Delhi"`, maxLeads: 50). | A physical, real-world commercial establishment owned by an organization. | A single verified identity anchor (phone number, domain, or Maps Place ID). | The existence and workflow lifecycle of a specific business **within a specific campaign**. |
| **Is it an outbound sales sequence?** | **No**. In RoVe, campaigns are research/discovery containers, not email dispatchers. | No. | No. | No, but it holds sales CRM stage (`prospectStatus`) and outreach notes. |
| **Tenancy Scope** | Scoped to one `organizationId`. | Scoped to one `organizationId`. Never shared across tenants. | Scoped to `(organizationId, kind, value)`. | Scoped to `(campaignId, businessId)`. |
| **Cardinality** | 1 Campaign $\to$ Many `CampaignLead`s.<br>1 Campaign $\to$ Many `Job`s. | 1 Business $\to$ Many `CampaignLead`s.<br>1 Business $\to$ Many `WebsiteSnapshot`s.<br>1 Business $\to$ Many `BusinessIdentity`s. | Many `BusinessIdentity`s $\to$ 1 `Business`. | 1 `CampaignLead` $\to$ 1 `Business`.<br>1 `CampaignLead` $\to$ 1 `Campaign`.<br>1 `CampaignLead` $\to$ 1 `Brief`.<br>1 `CampaignLead` $\to$ 1 `LeadScore`. |
| **Deduplication Strategy** | Unique `id`. | Intra-org deduplication on `(organizationId, provider, providerId)` and `(normalizedName, normalizedPhone, city)`. Duplicates link via `duplicateOfBusinessId`. | Unique constraint on `@@unique([organizationId, kind, value])`. | Unique constraint on `@@unique([campaignId, businessId])`. |
| **Key State Machine / Status Fields** | `status`: `DRAFT`, `DISCOVERING`, `PROCESSING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `CANCELLED` | Static entity (updated via enrichment). | Immutable identity key-value record. | `auditStatus`: `PENDING`, `COMPLETED`, `FAILED`, `SKIPPED_*`<br>`aiStatus`: `SKIPPED_GATE`, `PENDING`, `COMPLETED`<br>`prospectStatus`: `NEW`, `QUALIFIED`, `RESEARCHED`, `CONTACTED`, `SAVED`, `ARCHIVED` |

---

## 2. Relational Entity-Relationship (ER) Diagram

The following Mermaid diagram visualizes the primary key, foreign key, and unique constraint relationships connecting these four tables with storage artifacts, technical audits, scoring records, and outreach briefs.

```mermaid
erDiagram
    ORGANIZATION ||--o{ CAMPAIGN : "owns"
    ORGANIZATION ||--o{ BUSINESS : "owns"
    ORGANIZATION ||--o{ STORED_FILE : "owns"
    ORGANIZATION ||--o{ SERVICE_OFFER : "configures"

    CAMPAIGN ||--o{ CAMPAIGN_LEAD : "discovers (1:N)"
    CAMPAIGN ||--o{ JOB : "schedules (1:N)"
    CAMPAIGN ||--o{ EXCLUSION_DOMAIN : "contains (1:N)"
    CAMPAIGN ||--o{ USAGE_EVENT : "incurs (1:N)"

    BUSINESS ||--o{ CAMPAIGN_LEAD : "participates_in (1:N)"
    BUSINESS ||--o{ BUSINESS_IDENTITY : "identified_by (1:N)"
    BUSINESS ||--o{ WEBSITE_SNAPSHOT : "crawled_into (1:N)"
    BUSINESS ||--o| BUSINESS : "duplicateOf (intra-org hierarchy)"

    WEBSITE_SNAPSHOT ||--o{ SNAPSHOT_PAGE : "contains pages"
    SNAPSHOT_PAGE ||--o| STORED_FILE : "references htmlFileId"
    SNAPSHOT_PAGE ||--o| STORED_FILE : "references screenshotFileId"

    CAMPAIGN_LEAD ||--o{ TECHNICAL_AUDIT : "evaluated_by (1:N)"
    CAMPAIGN_LEAD ||--o{ AUDIT_ATTEMPT : "attempt_history (1:N)"
    CAMPAIGN_LEAD ||--o| LEAD_SCORE : "scored_by (1:1)"
    CAMPAIGN_LEAD ||--o| BRIEF : "synthesized_into (1:1)"
    CAMPAIGN_LEAD ||--o{ LEAD_TAG : "categorized_by (M:N)"

    TECHNICAL_AUDIT ||--o{ AUDIT_FINDING : "contains (1:N)"
    TECHNICAL_AUDIT ||--o| WEBSITE_SNAPSHOT : "references snapshotId"
    TECHNICAL_AUDIT ||--o| JOB : "executed_by jobId"

    BRIEF ||--o| STORED_FILE : "exports pdfFileId"

    BUSINESS {
        string id PK
        string organizationId FK
        string provider
        string providerId
        string name
        string normalizedName
        string phone
        string normalizedPhone
        string websiteUrl
        string normalizedDomain
        string websiteClass
        string duplicateOfBusinessId FK
    }

    BUSINESS_IDENTITY {
        string id PK
        string organizationId FK
        string businessId FK
        string kind "PHONE | DOMAIN | PROVIDER_PLACE"
        string value
    }

    CAMPAIGN {
        string id PK
        string organizationId FK
        string name
        string niche
        string serviceType
        string city
        string country
        int maxLeads
        string status
    }

    CAMPAIGN_LEAD {
        string id PK
        string campaignId FK
        string businessId FK
        string auditStatus
        string aiStatus
        int opportunityScore
        string prospectStatus
        string notes
    }

    LEAD_SCORE {
        string id PK
        string leadId FK "UNIQUE"
        int total
        int evidenceScore
        int fitScore
        int relevanceScore
        json breakdown
    }

    BRIEF {
        string id PK
        string leadId FK "UNIQUE"
        string status
        string aiStatus
        string headlineOpportunity
        string coldEmailDraft
        string callScriptDraft
        json content
    }
```

---

## 3. Comprehensive Code Query Map (Files, Lines, Functions & Purposes)

This section maps out where each database model is queried across the backend codebase, specifying the file path, exact line numbers, enclosing function, and operational purpose.

### 3.1 Queries on `Campaign` (`prisma.campaign`)

| File Path | Lines | Enclosing Function | Operation & Query Type | Operational Purpose |
| :--- | :--- | :--- | :--- | :--- |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 208–215 | `list(organizationId)` | `findMany` | Fetches all campaigns for an organization, counting associated leads and attaching the latest background execution job. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 228–234 | `getDetail(orgId, campaignId)` | `findFirst` | Retrieves single campaign metadata including domain exclusions and total lead counts. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 248–267 | `create(input)` | `create` | Persists a newly configured research campaign with nested exclusion domains. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 290–304 | `claimRun(orgId, campaignId)` | `findFirst` & `updateMany` | Atomically transitions a campaign from `DRAFT` or `COMPLETED` to `DISCOVERING` to prevent double-execution. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 332–339 | `cancel(orgId, campaignId)` | `update` | Cancels an ongoing campaign run (`status = "CANCELLED"`). |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 344–350 | `loadForDiscovery(campaignId)` | `findUnique` | Loads search criteria (`niche`, `city`, `country`, `maxLeads`, exclusions) for Google Maps ingestion. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 367–372 | `markDiscovering(campaignId)` | `updateMany` | Transitions status to `DISCOVERING`. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 375–379 | `campaignStatus(campaignId)` | `findUnique` | Reads the real-time campaign status during loop execution. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 387–390 | `setCampaignStatus(campaignId, status)` | `updateMany` | Directly updates campaign status (`COMPLETED`, `FAILED`, etc.). |
| [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts) | 31–35 | `AuditScheduler.schedule(campaignId)` | `findUnique` | Checks if campaign is valid and active before scheduling parallel audits. |
| [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts) | 54–58 | `AuditScheduler.schedule(campaignId)` | `updateMany` | Transitions status from `DISCOVERING` $\to$ `PROCESSING`. |
| [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts) | 138–142 | `completeIfIdle(campaignId)` | `updateMany` | Marks campaign `COMPLETED` or `PARTIALLY_COMPLETED` when no pending leads remain. |
| [`apps/api/src/features/audits/audit-join.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-join.ts) | 55–59 | `publishIfReady(prisma, payload)` | `updateMany` | In transaction: promotes campaign status to `COMPLETED` when all leads reach terminal audit states. |

---

### 3.2 Queries on `Business` (`prisma.business`)

| File Path | Lines | Enclosing Function | Operation & Query Type | Operational Purpose |
| :--- | :--- | :--- | :--- | :--- |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 429–437 | `createLeadAndRecordUsage(prisma, input)` | `findUnique` | **Deduplication Check 1**: Checks if business already exists under provider place ID `organizationId_provider_providerId`. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 441–450 | `createLeadAndRecordUsage(prisma, input)` | `findFirst` | **Deduplication Check 2**: Checks if business exists under `(organizationId, normalizedName, normalizedPhone, city)`. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 455–474 | `createLeadAndRecordUsage(prisma, input)` | `create` | Persists a newly discovered business record with categorized website class. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 477–486 | `createLeadAndRecordUsage(prisma, input)` | `findUnique` | Race recovery: re-reads the existing business if a concurrent worker created it simultaneously. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 569, 646, 905 | Multiple read functions | `include: { business: true }` | Joins the canonical business record onto `CampaignLead` queries to present name, phone, address, rating, and website. |

---

### 3.3 Purpose & Role of `BusinessIdentity` (`prisma.businessIdentity`)

`BusinessIdentity` is defined in [`apps/api/prisma/schema.prisma`](file:///Users/apple/Documents/roveAi/apps/api/prisma/schema.prisma) (lines 702–714):
```prisma
model BusinessIdentity {
  id             String       @id @default(cuid())
  organizationId String
  businessId     String
  kind           IdentityKind // PHONE, DOMAIN, PROVIDER_PLACE
  value          String       @db.VarChar(255)

  business Business @relation(fields: [businessId], references: [id], onDelete: Cascade)

  @@unique([organizationId, kind, value])
  @@index([businessId])
  @@map("business_identity")
}
```

#### What Purpose Does `BusinessIdentity` Serve?
1. **Multi-Key Identity Aliasing**: A real-world business entity rarely has only one identifier. A clinic might have:
   - Primary Phone: `+91 11 4123 4567` (landline)
   - Secondary Mobile: `+91 98110 12345` (reception)
   - Website Domain: `dermalife.in`
   - Alternate Landing Page: `dermalifeclinic.com`
   - Google Maps Place ID: `ChIJN1t_tDeuEmsRUsoyG83frY4`
2. **Eliminating Complex Multi-Column Or-Queries**: Instead of running slow, unindexed `OR` conditions across multiple nullable columns in the `Business` table, `BusinessIdentity` acts as an **inverted index**. The unique index `@@unique([organizationId, kind, value])` guarantees $O(1)$ lookups for any identifier.
3. **Cross-Provider Deduplication**: When integrating supplementary enrichment providers (e.g. Outscraper, Yelp, Facebook Graph, YellowPages), incoming records with different IDs can resolve to the same underlying `businessId`.

---

### 3.4 Queries on `CampaignLead` (`prisma.campaignLead`)

| File Path | Lines | Enclosing Function | Operation & Query Type | Operational Purpose |
| :--- | :--- | :--- | :--- | :--- |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 492–500 | `createLeadAndRecordUsage(...)` | `create` | Creates the junction connecting `campaignId` with `businessId` (`auditStatus = PENDING`, `aiStatus = SKIPPED_GATE`). |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 567–599 | `getLeadsSummary(orgId, campaignId, q)` | `findMany` | Primary query powering the **Prospect Management Workspace Table**. Filters by score, audit status, tags, prospect status; paginates results. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 600–603 | `getLeadsSummary(orgId, campaignId, q)` | `count` | Counts matching leads for table pagination. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 644–680 | `getLeadDetail(orgId, campaignId, leadId)` | `findFirst` | Powers the **Prospect Drawer slide-over**, loading technical audits, findings, 3D scores, and cold outreach drafts. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 747–777 | `updateLead(orgId, campaignId, leadId, input)` | `update` | Updates prospect sales pipeline stage (`prospectStatus`), user notes, `savedAt`, `archivedAt`, and syncs tags. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 792–828 | `bulkUpdateLeads(orgId, campaignId, leadIds, input)` | `updateMany` & transaction | Bulk-updates prospect status or archived state across multiple selected leads. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 902–916 | `findLeadsForBriefGeneration(...)` | `findMany` | Finds eligible leads whose audits completed and have not yet synthesized an AI brief. |
| [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts) | 928–960 | `getLeadsForExport(...)` | `findMany` | Gathers denormalized lead data for CSV export. |
| [`apps/api/src/features/campaigns/lead.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/lead.service.ts) | 233–236 | `generateBriefs(...)` | `updateMany` | Transitions `aiStatus` to `"PENDING"` when brief synthesis jobs are dispatched. |
| [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts) | 37–44 | `AuditScheduler.schedule(campaignId)` | `findMany` | Finds all leads with `auditStatus = PENDING` and `business.websiteClass = OWNED_SITE`. |
| [`apps/api/src/features/audits/audit-scheduler.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-scheduler.ts) | 72–75, 83–86 | `AuditScheduler.schedule(campaignId)` | `update` | Marks leads as `SKIPPED_NO_WEBSITE` or `SKIPPED_BUDGET` when limits are exceeded. |
| [`apps/api/src/features/audits/crawl.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.repository.ts) | 43–47 | `findLeadForCrawl(leadId)` | `findUnique` | Worker query: loads lead, campaign status, and business URL for crawling. |
| [`apps/api/src/features/audits/psi.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.repository.ts) | 42–46 | `findLeadForPsi(leadId)` | `findUnique` | Worker query: loads lead, campaign status, and business URL for PageSpeed analysis. |
| [`apps/api/src/features/audits/interpret.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.repository.ts) | 28–38 | `findLeadForInterpret(leadId)` | `findUnique` | Worker query: loads lead, business, audits, and all findings for AI brief synthesis. |
| [`apps/api/src/features/audits/interpret.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.repository.ts) | 120–126 | `saveInterpretation(...)` | `update` | In transaction: updates `opportunityScore` and marks `aiStatus = "COMPLETED"`. |
| [`apps/api/src/features/audits/audit-join.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-join.ts) | 43–46 | `publishIfReady(prisma, payload)` | `updateMany` | In transaction: updates `auditStatus = "COMPLETED"` (or `BLOCKED`, `UNREACHABLE`, `FAILED`). |
| [`apps/api/src/features/audits/audit-join.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/audit-join.ts) | 48–51 | `publishIfReady(prisma, payload)` | `findMany` | Checks sibling leads in the campaign to evaluate if the entire campaign has finished. |

---

## 4. How & Where Stored Records Are Reused (Bypassing Re-Fetch Calls)

A key engineering principle of RoVe AI is **zero redundant external HTTP/API requests**. Once an audit, HTML snapshot, or business profile is fetched, it is persisted and aggressively reused across workers and campaigns.

The following table summarizes the five primary reuse mechanisms, followed by their step-by-step code paths:

```
                    ┌────────────────────────────────────────────────────────┐
                    │               Incoming Job Request                     │
                    └──────────────────────────┬─────────────────────────────┘
                                               │
             ┌─────────────────────────────────┼─────────────────────────────────┐
             │                                 │                                 │
             ▼                                 ▼                                 ▼
   [ Crawler Worker ]                 [ PSI Worker ]                 [ Interpret Worker ]
             │                                 │                                 │
   Check 24h Snapshot Cache           Check Same-Day Audit Cache         Check Stored DB Snapshot
   findRecentSnapshot()               findRecentAudit()                  findLatestSnapshot()
             │                                 │                                 │
   Found in Storage?                  Found in DB?                       Found in DB?
     ├─ YES: storage.get()              ├─ YES: Copy metrics               ├─ YES: Use tech stack,
     │       Re-inspect cached HTML     │       & findings                         headings & forms
     │       NO HTTP fetch!             │       NO Google PSI API call!            NO Website crawl!
     └─ NO:  Fetch site via HTTP        └─ NO:  Call Google PSI API
             Hash & upload storage
```

---

### 4.1 Mechanism 1: Crawler 24-Hour Snapshot HTML Storage Reuse
- **File**: [`apps/api/src/features/audits/crawl.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.service.ts)
- **Functions**: `execute(payload)` (lines 62–67) and `reuseRecent(payload)` (lines 189–204)
- **Repository Method**: `CrawlRepository.findRecentSnapshot` in [`crawl.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.repository.ts) (lines 49–59)

#### Execution Path & Code:
```typescript
// apps/api/src/features/audits/crawl.service.ts (Lines 62–67)
const reused = await this.reuseRecent(payload);
if (reused) {
  console.log(`[CrawlService.execute] ♻️ Reusing cached snapshot from last 24h: ${reused.snapshotId}`);
  await this.writeCompleted(payload, reused.snapshotId, reused.pages);
  return;
}
```

```typescript
// apps/api/src/features/audits/crawl.service.ts (Lines 189–204)
private async reuseRecent(payload: AuditJobPayload): Promise<{ snapshotId: string; pages: PageInspect[] } | null> {
  const snapshot = await this.repository.findRecentSnapshot(
    payload.organizationId,
    payload.businessId,
    new Date(Date.now() - DAY_MS) // Last 24 hours
  );
  if (!snapshot || snapshot.pages.length === 0) return null;
  const pages: PageInspect[] = [];
  for (const page of snapshot.pages) {
    if (!page.htmlFile) return null;
    // REUSE: Directly retrieves the cached HTML from Object Storage
    const body = await this.storage.get(page.htmlFile.bucket, page.htmlFile.objectKey);
    if (!body) return null;
    pages.push(inspectPage(page.url, page.httpStatus ?? 0, body.toString("utf8"), page.htmlFile.contentType ?? "text/html"));
  }
  return { snapshotId: snapshot.id, pages };
}
```
- **How it saves calls**: When the same business website is audited across multiple campaigns (or re-audited within 24 hours), the crawler skips all outbound HTTP requests to the target website, downloads the raw HTML directly from object storage via `storage.get()`, runs DOM analysis, and completes the audit in milliseconds.

---

### 4.2 Mechanism 2: SHA-256 Content-Hash Snapshot Deduplication
- **File**: [`apps/api/src/features/audits/crawl.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.service.ts) (lines 141–149 & 216–222)
- **Repository Method**: `CrawlRepository.findSnapshotByHash` in [`crawl.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/crawl.repository.ts) (lines 61–71)

#### Execution Path & Code:
```typescript
// apps/api/src/features/audits/crawl.service.ts (Lines 216–222)
const hash = contentHash(documents.map(...));
const existing = await this.repository.findSnapshotByHash(
  payload.organizationId,
  payload.businessId,
  hash
);
if (existing) return existing.id; // REUSE: Skip re-uploading duplicate HTML files!
```
- **How it saves calls**: If a website was fetched and its cryptographic content hash matches an existing snapshot in the database, the service immediately returns the existing `snapshot.id` and skips uploading duplicate HTML files to Object Storage, reducing storage I/O and egress costs.

---

### 4.3 Mechanism 3: PageSpeed Insights (PSI) Same-Day Audit Reuse
- **File**: [`apps/api/src/features/audits/psi.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.service.ts)
- **Functions**: `execute(payload)` (lines 65–91) and `reuseToday(payload)` (lines 152–160)
- **Repository Method**: `PsiRepository.findRecentAudit` in [`psi.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.repository.ts) (lines 48–62)

#### Execution Path & Code:
```typescript
// apps/api/src/features/audits/psi.service.ts (Lines 65–70)
const reused = await this.reuseToday(payload);
if (reused) {
  console.log(`[PsiService.execute] ♻️ Reusing today's cached PSI audit for lead ${payload.leadId} (score: ${reused.score})`);
  await this.repository.replaceAudit(payload.jobId, {
    organizationId: payload.organizationId,
    leadId: payload.leadId,
    snapshotId: reused.snapshotId,
    module: "PERFORMANCE",
    status: "COMPLETED",
    score: reused.score,
    metrics: (reused.metrics ?? null) as Prisma.InputJsonValue | null,
    toolName: reused.toolName ?? "pagespeed-insights",
    toolVersion: reused.toolVersion ?? "v5",
    deviceProfile: "mobile",
    observedAt: reused.observedAt,
    failureReason: null,
    findings: reused.findings.map(...),
  });
  return;
}
```

```typescript
// apps/api/src/features/audits/psi.repository.ts (Lines 48–62)
findRecentAudit(leadId: string, businessId: string, since: Date) {
  return this.prisma.technicalAudit.findFirst({
    where: {
      module: "PERFORMANCE",
      status: "COMPLETED",
      observedAt: { gte: since }, // Since 00:00:00 UTC today
      OR: [
        { leadId },
        { lead: { businessId } }, // Reusable across different campaigns for same business!
      ],
    },
    orderBy: { observedAt: "desc" },
    include: { findings: true },
  });
}
```
- **How it saves calls**: Google PageSpeed Insights API has strict rate and quota limits. If a lead or business has already been audited for `PERFORMANCE` on the current calendar day, RoVe clones the verified metrics (`lcp_ms`, `cls`, `inp_ms`, `tbt_ms`, `score`) and findings (`SLOW_LCP`, `HIGH_CLS`, etc.) into the current job. It makes **zero** outbound calls to Google's API and incurs zero quota consumption.

---

### 4.4 Mechanism 4: Interpret Worker Offline Snapshot & Evidence Reuse
- **File**: [`apps/api/src/features/audits/interpret.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.service.ts) (lines 49–53)
- **Repository Method**: `InterpretRepository.findLatestSnapshot` in [`interpret.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/interpret.repository.ts) (lines 40–49)

#### Execution Path & Code:
```typescript
// apps/api/src/features/audits/interpret.service.ts (Lines 49–53)
const snapshot = await this.repository.findLatestSnapshot(
  payload.organizationId,
  lead.businessId
);
// Extracts techStack, headings, and form counts directly from the DB snapshot
const safeTechStack = Array.isArray(snapshot?.techStack) ? (snapshot.techStack as string[]) : [];
```
- **How it saves calls**: When synthesizing an AI brief or computing the 3D lead score, the `InterpretService` never makes network requests or crawls websites. It reads the pre-computed DOM signals (tech stack, title, forms, CTAs) directly from the `website_snapshot` and `snapshot_page` database records created by the earlier crawler worker.

---

### 4.5 Mechanism 5: Multi-Campaign Business Ingestion Reuse
- **File**: [`apps/api/src/features/campaigns/campaign.repository.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/campaigns/campaign.repository.ts)
- **Function**: `createLeadAndRecordUsage(prisma, input)` (lines 428–452)

#### Execution Path & Code:
```typescript
// apps/api/src/features/campaigns/campaign.repository.ts (Lines 429–452)
const existingByProvider = await this.prisma.business.findUnique({
  where: {
    organizationId_provider_providerId: {
      organizationId: input.organizationId,
      provider: MAPS_PROVIDER,
      providerId: input.providerId,
    },
  },
});

const existingByIdentity = existingByProvider
  ? existingByProvider
  : await this.prisma.business.findFirst({
      where: {
        organizationId: input.organizationId,
        normalizedName: input.normalizedName,
        normalizedPhone: input.normalizedPhone,
        city: input.city,
      },
    });

let business = existingByIdentity;
if (!business) {
  // Only insert a new business if it does not already exist
  business = await this.prisma.business.create({ ... });
}

// Associate the existing business with the new campaign
await this.prisma.campaignLead.create({
  data: {
    campaignId: input.campaignId,
    businessId: business.id, // REUSE: Links to existing canonical business
    ...
  },
});
```
- **How it saves calls**: When different users or campaigns search overlapping niches or geographical areas, Google Maps records are matched against existing records in PostgreSQL. If the business already exists in the organization, RoVe reuses the existing `business.id` and only creates a new `campaign_lead` row, preventing redundant entity creation and duplicate downstream audits.

---

### 4.6 Mechanism 6: Pointer-Based Object Storage Architecture (`StoredFile`)
- **Files**: [`apps/api/src/plugins/storage/local-storage.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/storage/local-storage.plugin.ts), [`apps/api/src/plugins/storage/gcs-storage.plugin.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/plugins/storage/gcs-storage.plugin.ts), [`apps/api/src/features/audits/psi.service.ts`](file:///Users/apple/Documents/roveAi/apps/api/src/features/audits/psi.service.ts) (line 118)

#### Architecture:
1. **Separation of Metadata and Payloads**: Heavy binary or raw JSON payloads (raw 500KB Lighthouse JSON results, multi-page HTML DOM files, generated PDF reports) are stored in Google Cloud Storage (or local dev storage).
2. **Postgres Pointer Storage**:
   - `stored_file` stores `{ id, bucket, objectKey, contentType, sizeBytes, checksum }`.
   - `technical_audit.metrics` stores `{ ...parsedMetrics, rawObjectKey: stored.objectKey }`.
   - `snapshot_page` stores `htmlFileId` referencing `stored_file.id`.
3. **On-Demand Hydration**: When the frontend prospect drawer or CSV export requires the detailed raw report, it reads from storage using the stored `objectKey` rather than straining the PostgreSQL connection pool with massive binary reads.
