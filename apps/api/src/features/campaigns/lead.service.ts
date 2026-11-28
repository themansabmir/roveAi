import { randomBytes } from "crypto";
import { ForbiddenError, InternalServerError, NotFoundError, ConflictError } from "@core/errors";
import { ProspectStatus } from "@prisma/client";
import { CampaignRepository, LeadSummaryRow, LeadView, LeadsSummaryResult, TagView } from "./campaign.repository";
import { BulkLeadsInput, LeadsQuery, UpdateLeadInput } from "./lead.schemas";
import { JobDispatcher } from "@features/jobs/job-dispatcher";
import { CreditRepository } from "@features/billing/credit.repository";
import { CreditService } from "@features/billing/credit.service";
import { CREDIT_RATES, CreateReservationItemInput, estimateStage2Cost } from "@features/billing/credit.types";

// ---------------------------------------------------------------------------
// CSV injection sanitization: prefix dangerous chars with a tab
// ---------------------------------------------------------------------------
function csvSafe(value: string | null | undefined): string {
  const str = value ?? "";
  return /^[=+\-@\t\r]/.test(str) ? `\t${str}` : str;
}

// ---------------------------------------------------------------------------
// computeNextAction — deterministic, no LLM calls
// ---------------------------------------------------------------------------
export function computeNextAction(lead: {
  archivedAt: string | null;
  prospectStatus: string;
  opportunityScore: number | null;
  auditStatus: string;
  aiStatus: string;
  brief: { id: string; aiStatus: string } | null | undefined;
}): { label: string; tone: "primary" | "warning" | "neutral" | "success" | "danger" } {
  if (lead.archivedAt != null) {
    return { label: "Archived", tone: "neutral" };
  }

  switch (lead.prospectStatus as ProspectStatus) {
    case "DISMISSED":
      return { label: "Dismissed", tone: "neutral" };

    case "CONTACTED":
      return { label: "Follow up", tone: "primary" };

    case "QUALIFIED": {
      const briefAiStatus = lead.brief?.aiStatus ?? lead.aiStatus;
      if (briefAiStatus === "COMPLETED") return { label: "Review evidence", tone: "success" };
      if (briefAiStatus === "PENDING") return { label: "Brief generating", tone: "neutral" };
      if (briefAiStatus === "SKIPPED_GATE" || briefAiStatus === "UNAVAILABLE") {
        return { label: "Generate brief", tone: "warning" };
      }
      return { label: "Generate brief", tone: "warning" };
    }

    case "RESEARCHED":
      if ((lead.opportunityScore ?? 0) >= 75) {
        return { label: "Qualify prospect", tone: "success" };
      }
      return { label: "Check service fit", tone: "warning" };

    case "NEW":
    default: {
      switch (lead.auditStatus) {
        case "SKIPPED_NO_WEBSITE":
          return { label: "Pitch web design", tone: "primary" };
        case "UNREACHABLE":
        case "BLOCKED":
        case "LOW_TEXT":
        case "SKIPPED_BY_ROBOTS":
          return { label: "Manual review", tone: "warning" };
        case "FAILED":
          return { label: "Retry audit", tone: "danger" };
        case "COMPLETED":
          return { label: "Review findings", tone: "primary" };
        case "PENDING":
        case "SKIPPED_BUDGET":
        case "SKIPPED_NOT_OWNED_SITE":
        default:
          return { label: "Run research", tone: "neutral" };
      }
    }
  }
}

// ---------------------------------------------------------------------------
// LeadService
// ---------------------------------------------------------------------------
export class LeadService {
  private readonly creditRepo: CreditRepository;
  private readonly creditService: CreditService;

  constructor(
    private readonly repository: CampaignRepository,
    creditService?: CreditService
  ) {
    this.creditRepo = new CreditRepository(repository.prisma);
    this.creditService = creditService ?? new CreditService(this.creditRepo);
  }

  async list(
    organizationId: string,
    campaignId: string,
    query: LeadsQuery,
  ): Promise<LeadsSummaryResult & { rows: (LeadSummaryRow & { nextAction: ReturnType<typeof computeNextAction> })[] }> {
    const result = await this.repository.getLeadsSummary(organizationId, campaignId, {
      page: query.page,
      pageSize: query.pageSize,
      search: query.search,
      prospectStatus: query.prospectStatus,
      scoreMin: query.scoreMin,
      scoreMax: query.scoreMax,
      tagIds: query.tagIds,
      archived: query.archived,
      savedOnly: query.savedOnly,
    });
    return {
      total: result.total,
      rows: result.rows.map((row) => ({
        ...row,
        nextAction: computeNextAction({
          archivedAt: row.archivedAt,
          prospectStatus: row.prospectStatus,
          opportunityScore: row.opportunityScore,
          auditStatus: row.auditStatus,
          aiStatus: row.aiStatus,
          brief: row.brief,
        }),
      })),
    };
  }

  async getDetail(organizationId: string, campaignId: string, leadId: string): Promise<LeadView> {
    const lead = await this.repository.getLeadDetail(organizationId, campaignId, leadId);
    if (!lead) throw new NotFoundError("Lead not found");
    return lead;
  }

  async update(
    organizationId: string,
    campaignId: string,
    leadId: string,
    input: UpdateLeadInput,
    userId: string,
  ): Promise<LeadView> {
    // Validate tag ownership before mutating
    if (input.tagIds?.length) {
      const ownedTags = await this.repository.prisma.prospectTag.findMany({
        where: { id: { in: input.tagIds }, organizationId },
        select: { id: true },
      });
      if (ownedTags.length !== input.tagIds.length) {
        throw new ForbiddenError("One or more tag IDs do not belong to this organization");
      }
    }

    const lead = await this.repository.updateLead(organizationId, campaignId, leadId, {
      prospectStatus: input.prospectStatus,
      notes: input.notes,
      savedAt: input.saved === true ? new Date() : input.saved === false ? null : undefined,
      savedByUserId: input.saved === true ? userId : input.saved === false ? null : undefined,
      archivedAt: input.archived === true ? new Date() : input.archived === false ? null : undefined,
      tagIds: input.tagIds,
    });

    if (!lead) throw new NotFoundError("Lead not found");
    return lead;
  }

  async bulk(
    organizationId: string,
    campaignId: string,
    input: BulkLeadsInput,
    userId: string,
  ): Promise<{ updatedCount: number }> {
    try {
      return await this.repository.bulkUpdateLeads(organizationId, campaignId, input.leadIds, input.action, {
        prospectStatus: input.prospectStatus,
        tagIds: input.tagIds,
        userId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("FORBIDDEN:")) throw new ForbiddenError(msg.replace("FORBIDDEN: ", ""));
      throw err;
    }
  }

  async listTags(organizationId: string): Promise<TagView[]> {
    return this.repository.listTags(organizationId);
  }

  async createTag(organizationId: string, name: string): Promise<TagView> {
    try {
      return await this.repository.createTag(organizationId, name);
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.includes("Unique constraint") ||
        (err as { code?: string }).code === "P2002"
      ) {
        throw new ConflictError(`Tag "${name}" already exists`);
      }
      throw err;
    }
  }

  async deleteTag(organizationId: string, tagId: string): Promise<void> {
    const deleted = await this.repository.deleteTag(organizationId, tagId);
    if (!deleted) throw new NotFoundError("Tag not found");
  }

  // ---------------------------------------------------------------------------
  // Brief generation — on-demand dispatch
  // ---------------------------------------------------------------------------

  async generateBriefs(
    organizationId: string,
    campaignId: string,
    leadIds: string[],
    dispatcher: JobDispatcher,
    clientBatchId?: string,
    force?: boolean
  ): Promise<{ dispatched: number; skipped: number; batchId: string }> {
    const prisma = this.repository.prisma;

    const { dispatched, skipped, batchId, jobsToDispatch } = await prisma.$transaction(
      async (tx) => {
        // 1. Wallet-first locking order — serializes concurrent brief-generation requests for this org
        const account = await this.creditRepo.getAccountForUpdate(tx, organizationId);
        if (!account) {
          throw new InternalServerError(
            `Credit account not found for organization ${organizationId}. This indicates a workspace initialization error.`
          );
        }

        // 2. Resolve batch identity: retry of in-flight batch vs genuinely new batch
        let resolvedBatchId = clientBatchId;
        if (!resolvedBatchId) {
          const activeJob = await tx.job.findFirst({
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
            resolvedBatchId = activeJob.batchId;
          } else {
            resolvedBatchId = `batch_${randomBytes(8).toString("hex")}`;
          }
        }

        // 3. Find eligible leads inside the locked transaction
        const eligible = await this.repository.findLeadsForBriefGeneration(
          organizationId,
          campaignId,
          leadIds,
          force,
          tx
        );

        const skippedCount = leadIds.length - eligible.length;
        if (eligible.length === 0) {
          return {
            dispatched: 0,
            skipped: skippedCount,
            batchId: resolvedBatchId,
            jobsToDispatch: [] as string[],
          };
        }

        // 4. Reserve credits atomically using shared estimation logic
        const idempotencyKey = `res:s2:${organizationId}:${campaignId}:batch:${resolvedBatchId}`;
        const { totalCredits: estimatedCredits } = estimateStage2Cost({
          eligibleLeadCount: eligible.length,
        });

        const reservation = await this.creditService.reserveInTx(tx, account, {
          organizationId,
          campaignId,
          batchId: resolvedBatchId,
          idempotencyKey,
          estimatedCredits,
        });

        // 5. Create INTERPRET jobs, reservation items & mark aiStatus = PENDING atomically
        const dispatchQueue: string[] = [];
        const reservationItems: CreateReservationItemInput[] = [];
        let dispatchedCount = 0;

        for (const lead of eligible) {
          let job = await tx.job.findFirst({
            where: { leadId: lead.id, campaignId, kind: "INTERPRET", batchId: resolvedBatchId },
            orderBy: { createdAt: "desc" },
          });
          if (!job) {
            job = await tx.job.create({
              data: {
                campaignId,
                organizationId,
                leadId: lead.id,
                batchId: resolvedBatchId,
                kind: "INTERPRET",
                status: "PENDING",
              },
            });
          }
          reservationItems.push({
            reservationId: reservation.id,
            leadId: lead.id,
            jobId: job.id,
            credits: CREDIT_RATES.BRIEF,
          });
          if (!job.dispatchedAt && job.status !== "COMPLETED" && job.status !== "CANCELLED") {
            dispatchQueue.push(job.id);
          }
          dispatchedCount++;
        }

        await this.creditRepo.createReservationItems(tx, reservationItems);

        await tx.campaignLead.updateMany({
          where: { id: { in: eligible.map((l) => l.id) } },
          data: { aiStatus: "PENDING" },
        });

        return {
          dispatched: dispatchedCount,
          skipped: skippedCount,
          batchId: resolvedBatchId,
          jobsToDispatch: dispatchQueue,
        };
      },
      { maxWait: 10000, timeout: 15000 }
    );

    // 6. Dispatch jobs via outbox AFTER transaction commits
    for (const jobId of jobsToDispatch) {
      await dispatcher.dispatchJob(jobId);
    }

    return { dispatched, skipped, batchId };
  }

  async exportCsv(
    organizationId: string,
    campaignId: string,
    leadIds?: string[],
    reportType?: "audit" | "briefs" | "full",
  ): Promise<string> {
    const rows = await this.repository.getLeadsForExport(organizationId, campaignId, leadIds);

    if (reportType === "audit") {
      const headers = [
        "Business Name",
        "Website",
        "Website Class",
        "City",
        "Rating",
        "Review Count",
        "Opportunity Score",
        "Audit Status",
        "Performance Score",
        "Technical SEO Status",
        "Next Action",
        "Tags",
        "Notes",
      ];
      const lines = [
        headers.map((h) => `"${h}"`).join(","),
        ...rows.map((r) => {
          const nextAction = computeNextAction({
            archivedAt: r.archivedAt,
            prospectStatus: r.prospectStatus,
            opportunityScore: r.opportunityScore,
            auditStatus: r.auditStatus,
            aiStatus: r.aiStatus,
            brief: r.brief,
          });
          const perfAudit = r.audits.find((a) => a.module === "PERFORMANCE");
          const seoAudit = r.audits.find((a) => a.module === "TECHNICAL_SEO");
          const cols = [
            csvSafe(r.business.name),
            csvSafe(r.business.websiteUrl),
            csvSafe(r.business.websiteClass),
            csvSafe(r.business.city),
            r.business.rating != null ? String(r.business.rating) : "",
            r.business.reviewCount != null ? String(r.business.reviewCount) : "",
            r.opportunityScore != null ? String(r.opportunityScore) : "",
            csvSafe(r.auditStatus),
            perfAudit?.score != null ? String(perfAudit.score) : "",
            csvSafe(seoAudit?.status ?? ""),
            csvSafe(nextAction.label),
            csvSafe(r.tags.map((t) => t.name).join("; ")),
            csvSafe(r.notes),
          ];
          return cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",");
        }),
      ];
      return lines.join("\r\n");
    }

    if (reportType === "briefs") {
      const headers = [
        "Business Name",
        "Website",
        "City",
        "Rating",
        "Review Count",
        "Opportunity Score",
        "AI Status",
        "Headline Opportunity",
        "Suggested Service",
        "Confidence",
        "Value Proposition",
        "Outreach Angle",
        "Cold Email Draft",
        "Phone Script Draft",
      ];
      const lines = [
        headers.map((h) => `"${h}"`).join(","),
        ...rows.map((r) => {
          const cols = [
            csvSafe(r.business.name),
            csvSafe(r.business.websiteUrl),
            csvSafe(r.business.city),
            r.business.rating != null ? String(r.business.rating) : "",
            r.business.reviewCount != null ? String(r.business.reviewCount) : "",
            r.opportunityScore != null ? String(r.opportunityScore) : "",
            csvSafe(r.aiStatus),
            csvSafe(r.brief?.headlineOpportunity),
            csvSafe(r.brief?.suggestedService),
            csvSafe(r.brief?.confidence),
            csvSafe(r.brief?.valueProposition),
            csvSafe(r.brief?.outreachAngle),
            csvSafe(r.brief?.coldEmailDraft),
            csvSafe(r.brief?.callScriptDraft),
          ];
          return cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",");
        }),
      ];
      return lines.join("\r\n");
    }

    const headers = [
      "Business Name",
      "Website",
      "Website Class",
      "City",
      "Rating",
      "Review Count",
      "Score",
      "Prospect Status",
      "Next Action",
      "Audit Status",
      "AI Status",
      "Headline Opportunity",
      "Tags",
      "Notes",
      "Saved",
      "Archived",
    ];

    const lines = [
      headers.map((h) => `"${h}"`).join(","),
      ...rows.map((r) => {
        const nextAction = computeNextAction({
          archivedAt: r.archivedAt,
          prospectStatus: r.prospectStatus,
          opportunityScore: r.opportunityScore,
          auditStatus: r.auditStatus,
          aiStatus: r.aiStatus,
          brief: r.brief,
        });
        const cols = [
          csvSafe(r.business.name),
          csvSafe(r.business.websiteUrl),
          csvSafe(r.business.websiteClass),
          csvSafe(r.business.city),
          r.business.rating != null ? String(r.business.rating) : "",
          r.business.reviewCount != null ? String(r.business.reviewCount) : "",
          r.opportunityScore != null ? String(r.opportunityScore) : "",
          csvSafe(r.prospectStatus),
          csvSafe(nextAction.label),
          csvSafe(r.auditStatus),
          csvSafe(r.aiStatus),
          csvSafe(r.brief?.headlineOpportunity),
          csvSafe(r.tags.map((t) => t.name).join("; ")),
          csvSafe(r.notes),
          r.savedAt ? "Yes" : "No",
          r.archivedAt ? "Yes" : "No",
        ];
        return cols.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",");
      }),
    ];

    return lines.join("\r\n");
  }
}

