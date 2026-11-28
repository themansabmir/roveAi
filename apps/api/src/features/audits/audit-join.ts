import { AuditModule, AuditStatus, PrismaClient } from "@prisma/client";
import { AuditJobPayload } from "@plugins/queue/queue.types";
import { JobPublisher } from "./audit-scheduler";
import { campaignOutcome, leadAuditStatus, REQUIRED_MODULES } from "./join";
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
  const payload = (maybePayload ?? queueOrPayload) as AuditJobPayload;
  console.log(`[JoinBarrier.publishIfReady] 🔀 Evaluating lead completion for lead: ${payload.leadId} (jobId: ${payload.jobId})`);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${payload.leadId}, ${0}::bigint))`;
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

    const status = leadAuditStatus([...latest.entries()].map(([module, moduleStatus]) => ({ module, status: moduleStatus })));
    if (!status) {
      console.log(`[JoinBarrier.publishIfReady] ⏳ Sibling audit module still running for lead ${payload.leadId}. Exiting lock.`);
      return null;
    }

    console.log(`[JoinBarrier.publishIfReady] 🎉 All modules reached terminal state! Updating lead ${payload.leadId} auditStatus -> "${status}"`);
    await tx.campaignLead.updateMany({
      where: { id: payload.leadId, auditStatus: "PENDING" },
      data: { auditStatus: status },
    });

    // 1. GATE: Verify discovery job has finished before evaluating campaign completion
    const discoverJob = await tx.job.findFirst({
      where: { campaignId: payload.campaignId, kind: "DISCOVER" },
      orderBy: { createdAt: "desc" },
    });
    if (!discoverJob || discoverJob.status !== "COMPLETED") {
      console.log(`[JoinBarrier.publishIfReady] ⏳ Discovery job still running for campaign ${payload.campaignId}; skipping campaign settlement.`);
      return null;
    }

    // 2. Verify all campaign leads have terminal auditStatus
    const leads = await tx.campaignLead.findMany({
      where: { campaignId: payload.campaignId },
      select: { auditStatus: true },
    });
    const nextCampaign = campaignOutcome(leads.map((lead) => lead.auditStatus));
    if (nextCampaign) {
      console.log(`[JoinBarrier.publishIfReady] 🏆 All campaign leads evaluated! Campaign status -> "${nextCampaign}"`);
      const won = await tx.campaign.updateMany({
        where: { id: payload.campaignId, status: { in: ["PROCESSING", "DISCOVERING"] } },
        data: { status: nextCampaign },
      });

      // 3. ATOMIC SHARED SETTLEMENT: Winning worker settles Stage 1 reservation in same transaction
      if (won.count === 1) {
        console.log(`[JoinBarrier.publishIfReady] 💳 Coordinating atomic Stage 1 settlement for run ${discoverJob.id}...`);
        const creditRepo = new CreditRepository(prisma);
        const creditService = new CreditService(creditRepo);
        await creditService.settleStage1InTx(tx, {
          organizationId: payload.organizationId,
          campaignId: payload.campaignId,
          runId: discoverJob.id,
        });
      }
    }
    return null;
  });
}
