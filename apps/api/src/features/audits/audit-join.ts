import { AuditModule, AuditStatus, Prisma, PrismaClient } from "@prisma/client";
import { AuditJobPayload } from "@plugins/queue/queue.types";
import { JobDispatcher } from "@features/jobs/job-dispatcher";
import { JobPublisher } from "./audit-scheduler";
import { campaignOutcome, leadAuditStatus, REQUIRED_MODULES } from "./join";
import { computeLeadScoreBreakdown, persistLeadScore } from "./scoring/lead-scoring";
import { CreditRepository } from "@features/billing/credit.repository";
import { CreditService } from "@features/billing/credit.service";

export async function publishIfReady(
  prisma: PrismaClient,
  queue: JobPublisher,
  payload: AuditJobPayload
): Promise<void>;
export async function publishIfReady(
  prisma: PrismaClient,
  payload: AuditJobPayload
): Promise<void>;
export async function publishIfReady(
  prisma: PrismaClient,
  queueOrPayload: JobPublisher | AuditJobPayload,
  maybePayload?: AuditJobPayload
): Promise<void> {
  const queue = maybePayload ? (queueOrPayload as JobPublisher) : undefined;
  const payload = (maybePayload ?? queueOrPayload) as AuditJobPayload;
  console.log(`[JoinBarrier.publishIfReady] 🔀 Evaluating lead completion for lead: ${payload.leadId} (jobId: ${payload.jobId})`);
  const { interpretJobId, interpretJobIds, releaseInterpretForLead } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "campaign_lead" WHERE id = ${payload.leadId} FOR UPDATE`
    );

    const currentLeadMeta = await tx.campaignLead.findUnique({
      where: { id: payload.leadId },
      select: { auditBatchId: true, aiStatus: true },
    });

    const batch = currentLeadMeta?.auditBatchId
      ? await tx.auditBatch.findUnique({
          where: { id: currentLeadMeta.auditBatchId },
        })
      : await tx.auditBatch.findFirst({
          where: { campaignId: payload.campaignId, status: "PROCESSING" },
          orderBy: { createdAt: "desc" },
        });

    let requiredModules: AuditModule[] = REQUIRED_MODULES;
    if (batch?.toolsRequested && batch.toolsRequested.length > 0) {
      const derived: AuditModule[] = [];
      if (batch.toolsRequested.includes("TECHNOLOGY")) {
        derived.push("TECHNICAL_SEO", "WEBSITE_EXPERIENCE");
      }
      if (batch.toolsRequested.includes("PERFORMANCE")) {
        derived.push("PERFORMANCE");
      }
      if (derived.length > 0) requiredModules = derived;
    }

    const audits = await tx.technicalAudit.findMany({
      where: { leadId: payload.leadId, module: { in: REQUIRED_MODULES } },
      orderBy: { createdAt: "desc" },
      select: { module: true, status: true },
    });
    const latest = new Map<AuditModule, AuditStatus>();
    for (const audit of audits) {
      if (!latest.has(audit.module)) latest.set(audit.module, audit.status);
    }
    const moduleSummary = [...latest.entries()].map(([mod, st]) => `${mod}: ${st}`).join(", ");
    console.log(`[JoinBarrier.publishIfReady] 📋 Module states for lead ${payload.leadId} -> [${moduleSummary || "none"}]`);

    const status = leadAuditStatus(
      [...latest.entries()].map(([module, moduleStatus]) => ({ module, status: moduleStatus })),
      requiredModules
    );
    if (!status) {
      console.log(`[JoinBarrier.publishIfReady] ⏳ Sibling audit module still running for lead ${payload.leadId}. Exiting lock.`);
      return { interpretJobId: null, interpretJobIds: [], releaseInterpretForLead: null as { batchId: string; reason: string } | null };
    }

    console.log(`[JoinBarrier.publishIfReady] 🎉 All modules reached terminal state! Updating lead ${payload.leadId} auditStatus -> "${status}"`);
    await tx.campaignLead.updateMany({
      where: { id: payload.leadId, auditStatus: { in: ["PENDING", "QUEUED", "RUNNING"] } },
      data: { auditStatus: status },
    });

    // Compute and persist 3D lead score (Gap Index, Fit Score, Commercial Viability)
    if (status === "COMPLETED" || status === "PARTIALLY_COMPLETED") {
      const fullLead = await tx.campaignLead.findUnique({
        where: { id: payload.leadId },
        include: {
          campaign: true,
          business: true,
          audits: { include: { findings: true } },
        },
      });

      if (fullLead && fullLead.business) {
        const serviceOffers = await tx.serviceOffer.findMany({
          where: { organizationId: payload.organizationId, active: true },
          select: { name: true, codes: true, active: true },
        });
        const latestAttempts = await tx.auditAttempt.findMany({
          where: { leadId: payload.leadId },
          orderBy: { observedAt: "desc" },
          distinct: ["module"],
          select: { module: true, status: true, observedAt: true },
        });
        const scoreBreakdown = computeLeadScoreBreakdown({
          lead: fullLead,
          serviceOffers,
          latestAttempts,
        });
        await persistLeadScore(tx, payload.leadId, scoreBreakdown);
        console.log(`[JoinBarrier.publishIfReady] 📊 Persisted 3D lead score (priorityRank: ${scoreBreakdown.priorityRank}, gapIndex: ${scoreBreakdown.gapIndex}) for lead ${payload.leadId}`);
      }
    }

    // Track whether top-N finalizer ran and produced job IDs to dispatch
    let topNInterpretJobIds: string[] = [];

    if (batch) {
      const updatedBatch = await tx.auditBatch.update({
        where: { id: batch.id },
        data: { completedLeadCount: { increment: 1 } },
      });

      const isLastLead = updatedBatch.completedLeadCount === batch.leadCount;

      if (batch.topNBriefsCount !== null) {
        // Top-N mode: do NOT dispatch INTERPRET per-lead.
        // Only when the last lead finishes do we select top N and queue briefs.
        if (isLastLead) {
          console.log(`[JoinBarrier.publishIfReady] 🏆 Last lead in batch ${batch.id}. Running top-N finalizer (N=${batch.topNBriefsCount}).`);
          const topLeads = await tx.campaignLead.findMany({
            where: {
              campaignId: payload.campaignId,
              auditBatchId: batch.id,
              aiStatus: "NOT_REQUESTED",
              auditStatus: { in: ["COMPLETED", "PARTIALLY_COMPLETED"] },
            },
            orderBy: { opportunityScore: "desc" },
            take: batch.topNBriefsCount,
            select: { id: true },
          });

          if (topLeads.length > 0) {
            const topLeadIds = topLeads.map((l) => l.id);
            await tx.campaignLead.updateMany({
              where: { id: { in: topLeadIds } },
              data: { aiStatus: "QUEUED" },
            });

            // Create INTERPRET Job rows for each top lead
            for (const topLead of topLeads) {
              let interpret = await tx.job.findFirst({
                where: { leadId: topLead.id, campaignId: payload.campaignId, kind: "INTERPRET" },
                orderBy: { createdAt: "desc" },
              });
              if (!interpret) {
                interpret = await tx.job.create({
                  data: {
                    campaignId: payload.campaignId,
                    organizationId: payload.organizationId,
                    leadId: topLead.id,
                    batchId: batch.id,
                    kind: "INTERPRET",
                    status: "PENDING",
                  },
                });
                console.log(`[JoinBarrier.publishIfReady] 📋 Created INTERPRET Job row for top-N lead ${topLead.id}: ${interpret.id}`);
              }
              if (!interpret.dispatchedAt) {
                topNInterpretJobIds.push(interpret.id);
              }
            }
          }
        } else {
          console.log(`[JoinBarrier.publishIfReady] ℹ️ Top-N mode: waiting for remaining ${batch.leadCount - updatedBatch.completedLeadCount} lead(s) in batch ${batch.id}.`);
        }

        // In top-N mode, skip the per-lead INTERPRET dispatch below
        const leads = await tx.campaignLead.findMany({
          where: { campaignId: payload.campaignId },
          select: { auditStatus: true },
        });
        const nextCampaign = campaignOutcome(leads.map((lead) => lead.auditStatus));
        if (nextCampaign) {
          console.log(`[JoinBarrier.publishIfReady] 🏆 All campaign leads evaluated! Campaign status -> "${nextCampaign}"`);
          await tx.campaign.updateMany({
            where: { id: payload.campaignId, status: { in: ["PROCESSING", "DISCOVERING"] } },
            data: { status: nextCampaign },
          });
          await tx.auditBatch.updateMany({
            where: { campaignId: payload.campaignId, status: "PROCESSING" },
            data: { status: "COMPLETED", completedAt: new Date() },
          });
        }
        return { interpretJobId: null, interpretJobIds: topNInterpretJobIds, releaseInterpretForLead: null };
      }
      // else: fall through to per-lead logic below (topNBriefsCount is null)
    }

    // ---------------------------------------------------------------------------
    // Per-lead campaign outcome check
    // ---------------------------------------------------------------------------
    const leads = await tx.campaignLead.findMany({
      where: { campaignId: payload.campaignId },
      select: { auditStatus: true },
    });
    const nextCampaign = campaignOutcome(leads.map((lead) => lead.auditStatus));
    if (nextCampaign) {
      console.log(`[JoinBarrier.publishIfReady] 🏆 All campaign leads evaluated! Campaign status -> "${nextCampaign}"`);
      await tx.campaign.updateMany({
        where: { id: payload.campaignId, status: { in: ["PROCESSING", "DISCOVERING"] } },
        data: { status: nextCampaign },
      });
      await tx.auditBatch.updateMany({
        where: { campaignId: payload.campaignId, status: "PROCESSING" },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
    }

    const currentLead = await tx.campaignLead.findUnique({
      where: { id: payload.leadId },
      select: { aiStatus: true },
    });

    // Only dispatch INTERPRET if AI Brief generation was explicitly requested (aiStatus === "QUEUED" or "PENDING")
    if (currentLead?.aiStatus !== "QUEUED" && currentLead?.aiStatus !== "PENDING") {
      console.log(`[JoinBarrier.publishIfReady] ℹ️ AI Brief not requested for lead ${payload.leadId} (aiStatus: ${currentLead?.aiStatus}). Settling lead report.`);
      return { interpretJobId: null, interpretJobIds: [], releaseInterpretForLead: null };
    }

    // If all audit modules failed (not COMPLETED or PARTIALLY_COMPLETED), skip INTERPRET and release its reserved credits
    if (status !== "COMPLETED" && status !== "PARTIALLY_COMPLETED") {
      await tx.campaignLead.update({
        where: { id: payload.leadId },
        data: { aiStatus: "SKIPPED_GATE" },
      });
      return {
        interpretJobId: null,
        interpretJobIds: [],
        releaseInterpretForLead: batch ? { batchId: batch.id, reason: `Audit ended with ${status}` } : null,
      };
    }

    let interpret = await tx.job.findFirst({
      where: { leadId: payload.leadId, campaignId: payload.campaignId, kind: "INTERPRET" },
      orderBy: { createdAt: "desc" },
    });
    if (!interpret) {
      interpret = await tx.job.create({
        data: {
          campaignId: payload.campaignId,
          organizationId: payload.organizationId,
          leadId: payload.leadId,
          batchId: batch?.id ?? null,
          kind: "INTERPRET",
          status: "PENDING",
        },
      });
      console.log(`[JoinBarrier.publishIfReady] 📋 Created INTERPRET Job row: ${interpret.id}`);
    }
    if (interpret.dispatchedAt) {
      console.log(`[JoinBarrier.publishIfReady] ℹ️ INTERPRET job already dispatched (${interpret.queueJobId})`);
      return { interpretJobId: null, interpretJobIds: [], releaseInterpretForLead: null };
    }

    return { interpretJobId: interpret.id, interpretJobIds: [], releaseInterpretForLead: null };
  });

  // Release reserved AI Brief item if all audit modules failed
  if (releaseInterpretForLead) {
    const creditService = new CreditService(new CreditRepository(prisma));
    await creditService
      .releaseStage2Item({
        organizationId: payload.organizationId,
        campaignId: payload.campaignId,
        batchId: releaseInterpretForLead.batchId,
        leadId: payload.leadId,
        kind: "INTERPRET",
        reason: releaseInterpretForLead.reason,
      })
      .catch(() => {});
  }

  // Dispatch top-N INTERPRET jobs (finalizer path)
  if (interpretJobIds.length > 0) {
    if (queue) {
      const dispatcher = new JobDispatcher(prisma, queue);
      for (const jobId of interpretJobIds) {
        console.log(`[JoinBarrier.publishIfReady] 📤 Dispatching top-N interpret job ${jobId}`);
        await dispatcher.dispatchJob(jobId);
      }
    }
    return;
  }

  if (!interpretJobId) return;
  console.log(`[JoinBarrier.publishIfReady] 📤 Dispatching downstream interpret job ${interpretJobId}`);
  if (queue) {
    const dispatcher = new JobDispatcher(prisma, queue);
    await dispatcher.dispatchJob(interpretJobId);
  }
}
