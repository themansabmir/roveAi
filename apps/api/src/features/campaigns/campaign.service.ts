import { WebsiteFilter } from "@prisma/client";
import { BadRequestError, NotFoundError } from "@core/errors";
import { loadConfig } from "@core/config";
import { IQueueService } from "@plugins/queue/queue.types";
import { hostOf } from "./normalize";
import { CampaignDetail, CampaignRepository, CampaignSummary } from "./campaign.repository";
import { CreateCampaignInput } from "./campaign.schemas";
import { JobDispatcher } from "@features/jobs/job-dispatcher";
import { CreditRepository } from "@features/billing/credit.repository";
import { CreditService } from "@features/billing/credit.service";

export class CampaignService {
  private readonly dispatcher: JobDispatcher;
  private readonly creditRepo: CreditRepository;
  private readonly creditService: CreditService;

  constructor(
    private readonly repository: CampaignRepository,
    queue: IQueueService,
    creditService?: CreditService
  ) {
    this.dispatcher = new JobDispatcher(repository.prisma, queue);
    this.creditRepo = new CreditRepository(repository.prisma);
    this.creditService = creditService ?? new CreditService(this.creditRepo);
  }

  list(organizationId: string): Promise<CampaignSummary[]> {
    return this.repository.list(organizationId);
  }

  async get(organizationId: string, campaignId: string): Promise<CampaignDetail> {
    const campaign = await this.repository.getDetail(organizationId, campaignId);
    if (!campaign) throw new NotFoundError("Campaign not found");
    return campaign;
  }

  async create(organizationId: string, input: CreateCampaignInput): Promise<CampaignDetail> {
    const exclusionDomains = normalizeExclusions(input.exclusionDomains ?? []);
    return this.repository.create({
      organizationId,
      niche: input.niche,
      serviceType: input.serviceType,
      city: input.city,
      region: input.region,
      country: input.country,
      maxLeads: input.maxLeads,
      minRating: input.minRating ?? null,
      minReviewCount: input.minReviewCount ?? null,
      websiteFilter: toFilter(input.websiteFilter ?? "either"),
      exclusionDomains,
    });
  }

  async run(organizationId: string, campaignId: string): Promise<CampaignDetail> {
    console.log(`[CampaignService.run] 🎯 Initiating run for campaignId: ${campaignId}`);
    const existing = await this.get(organizationId, campaignId);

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
        // Ensure dispatched
        await this.dispatcher.dispatchJob(latestJob.id);
        return this.get(organizationId, campaignId);
      }
    }

    // 2. Claim execution run
    const claim = await this.repository.claimRun(organizationId, campaignId);
    if (claim === "missing") throw new NotFoundError("Campaign not found");
    if (claim === "busy") {
      console.log(`[CampaignService.run] ⚠️ Campaign ${campaignId} is already running (${existing.status})`);
      return this.get(organizationId, campaignId);
    }
    console.log(`[CampaignService.run] ✅ Claimed campaign run. Campaign status -> QUEUED`);

    // 3. Quota pre-check (monthly guardrail)
    const [used, limit] = await Promise.all([
      this.repository.mapsUsedThisMonth(organizationId),
      this.repository.mapsRecordLimit(organizationId),
    ]);
    if (used + existing.maxLeads > limit) {
      await this.repository.setCampaignStatus(campaignId, existing.status);
      throw new BadRequestError("This run would exceed the monthly Maps record ceiling.");
    }

    // 4. Calculate Stage 1 estimated reservation: maxLeads * (1 [Maps] + maxPages [Crawl] + 2 [PSI])
    const config = loadConfig();
    const effectiveMaxPages = config.CRAWL_MAX_PAGES;
    const estimatedCredits = existing.maxLeads * (1 + effectiveMaxPages + 2);

    // 5. Create Job and reserve credits atomically
    let job: { id: string; status: string; attemptCount: number };
    try {
      job = await this.repository.createJob(campaignId, organizationId);
      console.log(`[CampaignService.run] 📋 Created Job row (id: ${job.id}, kind: DISCOVER, status: PENDING)`);

      await this.creditService.reserve({
        organizationId,
        idempotencyKey: `res:s1:${organizationId}:${campaignId}:run:${job.id}`,
        estimatedCredits,
        campaignId,
        runId: job.id,
        jobId: job.id,
      });
      console.log(`[CampaignService.run] 💳 Reserved ${estimatedCredits} credits for run ${job.id}`);
    } catch (err) {
      console.error(`[CampaignService.run] ❌ Reservation failed, reverting campaign status:`, err);
      await this.repository.setCampaignStatus(campaignId, existing.status);
      throw err;
    }

    // 6. Dispatch via outbox
    console.log(`[CampaignService.run] 📤 Dispatching DISCOVER job via JobDispatcher (id: ${job.id})`);
    await this.dispatcher.dispatchJob(job.id);
    return this.get(organizationId, campaignId);
  }

  async cancel(organizationId: string, campaignId: string): Promise<CampaignDetail> {
    const campaign = await this.repository.cancel(organizationId, campaignId);
    if (!campaign) throw new NotFoundError("Campaign not found");

    // Release any OPEN reservation associated with this campaign
    const latestJob = await this.repository.latestJob(campaignId);
    if (latestJob) {
      const openRes = await this.creditRepo.findActiveReservationForRun(
        organizationId,
        campaignId,
        latestJob.id
      );
      if (openRes) {
        await this.creditService.release({
          organizationId,
          reservationId: openRes.id,
          reason: `Campaign ${campaignId} cancelled by user`,
        });
      }
    }

    return campaign;
  }
}

function toFilter(value: "owned" | "missing" | "either"): WebsiteFilter {
  if (value === "owned") return "OWNED";
  if (value === "missing") return "MISSING";
  return "EITHER";
}

function normalizeExclusions(values: string[]): string[] {
  const seen = new Set<string>();
  const domains: string[] = [];
  for (const value of values) {
    const domain = hostOf(value);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    domains.push(domain);
  }
  return domains;
}
