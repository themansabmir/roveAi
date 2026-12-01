import {
  CreditAccount,
  CreditLedger,
  CreditPack,
  CreditReservation,
  CreditReservationItemStatus,
  JobKind,
  Prisma,
  PrismaClient,
  ReservationStatus,
} from "@prisma/client";
import {
  CreateReservationItemInput,
  CreditAccountView,
  CreditLedgerView,
  CreditPackView,
  CreditReservationItemView,
  CreditReservationView,
  ReserveCreditInput,
} from "./credit.types";

export type DbClient = PrismaClient | Prisma.TransactionClient;

function toAccountView(row: Pick<CreditAccount, "id" | "organizationId" | "balance" | "reserved" | "lifetimeGranted" | "updatedAt">): CreditAccountView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    balance: Number(row.balance),
    reserved: Number(row.reserved),
    lifetimeGranted: Number(row.lifetimeGranted),
    updatedAt: row.updatedAt,
  };
}

function toReservationView(row: CreditReservation): CreditReservationView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    campaignId: row.campaignId,
    jobId: row.jobId,
    runId: row.runId,
    batchId: row.batchId,
    idempotencyKey: row.idempotencyKey ?? "",
    estimated: Number(row.estimated),
    captured: Number(row.captured),
    uncovered: row.uncovered,
    status: row.status,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toLedgerView(row: CreditLedger): CreditLedgerView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    kind: row.kind,
    amount: Number(row.amount),
    balanceAfter: Number(row.balanceAfter),
    reservationId: row.reservationId,
    usageEventId: row.usageEventId,
    paymentId: row.paymentId,
    reason: row.reason,
    createdAt: row.createdAt,
  };
}

function toPackView(row: Pick<CreditPack, "id" | "code" | "name" | "credits" | "priceCents" | "currency" | "sortOrder">): CreditPackView {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    credits: Number(row.credits),
    priceCents: row.priceCents,
    currency: row.currency,
    sortOrder: row.sortOrder,
  };
}

export class CreditRepository {
  constructor(public readonly prisma: PrismaClient) { }

  async getAccount(organizationId: string, client: DbClient = this.prisma): Promise<CreditAccountView | null> {
    const row = await client.creditAccount.findUnique({
      where: { organizationId },
    });
    return row ? toAccountView(row) : null;
  }

  /**
   * Acquire a PostgreSQL row-level lock on the organization's credit wallet.
   * Any concurrent transaction attempting to read or update this account FOR UPDATE
   * will block until this transaction commits or rolls back.
   */
  async getAccountForUpdate(tx: Prisma.TransactionClient, organizationId: string): Promise<CreditAccountView | null> {
    const rows = await tx.$queryRaw<CreditAccount[]>`
      SELECT "id", "organizationId", "balance", "reserved", "lifetimeGranted", "updatedAt"
      FROM "credit_account"
      WHERE "organizationId" = ${organizationId}
      FOR UPDATE
    `;
    return rows[0] ? toAccountView(rows[0]) : null;
  }

  async findReservationByKey(
    idempotencyKey: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    const row = await client.creditReservation.findUnique({
      where: { idempotencyKey },
    });
    return row ? toReservationView(row) : null;
  }

  async findReservationById(
    reservationId: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    const row = await client.creditReservation.findUnique({
      where: { id: reservationId },
    });
    return row ? toReservationView(row) : null;
  }

  async findActiveReservationForRun(
    organizationId: string,
    campaignId: string,
    runId: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    const row = await client.creditReservation.findFirst({
      where: {
        organizationId,
        campaignId,
        runId,
        status: "OPEN",
      },
    });
    return row ? toReservationView(row) : null;
  }

  async findActiveReservationForBatch(
    organizationId: string,
    campaignId: string,
    batchId: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    const row = await client.creditReservation.findFirst({
      where: {
        organizationId,
        campaignId,
        batchId,
        status: "OPEN",
      },
    });
    return row ? toReservationView(row) : null;
  }

  async findLatestReservationForBatch(
    organizationId: string,
    campaignId: string,
    batchId: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    const row = await client.creditReservation.findFirst({
      where: {
        organizationId,
        campaignId,
        batchId,
      },
      orderBy: { createdAt: "desc" },
    });
    return row ? toReservationView(row) : null;
  }

  async createReservation(
    tx: Prisma.TransactionClient,
    input: ReserveCreditInput
  ): Promise<CreditReservationView> {
    const row = await tx.creditReservation.create({
      data: {
        organizationId: input.organizationId,
        idempotencyKey: input.idempotencyKey,
        estimated: input.estimatedCredits,
        status: "OPEN",
        campaignId: input.campaignId,
        jobId: input.jobId,
        runId: input.runId,
        batchId: input.batchId,
        expiresAt: input.expiresAt ?? null,
      },
    });
    return toReservationView(row);
  }

  async updateReservation(
    tx: Prisma.TransactionClient,
    reservationId: string,
    data: { status?: ReservationStatus; captured?: number; uncovered?: number }
  ): Promise<CreditReservationView> {
    const row = await tx.creditReservation.update({
      where: { id: reservationId },
      data,
    });
    return toReservationView(row);
  }

  async updateAccount(
    tx: Prisma.TransactionClient,
    organizationId: string,
    data: {
      balance?: number;
      reserved?: number;
      lifetimeGranted?: number;
    }
  ): Promise<CreditAccountView> {
    const row = await tx.creditAccount.update({
      where: { organizationId },
      data,
    });
    return toAccountView(row);
  }

  async appendLedger(
    tx: Prisma.TransactionClient,
    data: {
      organizationId: string;
      kind: "GRANT" | "PURCHASE" | "RESERVE" | "COMMIT" | "RELEASE" | "REFUND" | "ADJUST";
      amount: number;
      balanceAfter: number;
      reason: string;
      reservationId?: string | null;
      usageEventId?: string | null;
      paymentId?: string | null;
    }
  ): Promise<CreditLedgerView> {
    const row = await tx.creditLedger.create({
      data: {
        organizationId: data.organizationId,
        kind: data.kind,
        amount: data.amount,
        balanceAfter: data.balanceAfter,
        reason: data.reason,
        reservationId: data.reservationId ?? null,
        usageEventId: data.usageEventId ?? null,
        paymentId: data.paymentId ?? null,
      },
    });
    return toLedgerView(row);
  }

  async getLedgerSum(organizationId: string, client: DbClient = this.prisma): Promise<number> {
    const aggregate = await client.creditLedger.aggregate({
      where: { organizationId },
      _sum: { amount: true },
    });
    return Number(aggregate._sum.amount ?? 0);
  }

  /**
   * Authoritative count of billable usage events for an exact Stage 1 campaign run.
   */
  async getUsageCountsForRun(
    tx: Prisma.TransactionClient,
    organizationId: string,
    runId: string
  ): Promise<{ mapsCount: number; crawlPageCount: number; psiRunCount: number }> {
    const events = await tx.usageEvent.groupBy({
      by: ["kind"],
      where: {
        organizationId,
        runId,
        kind: { in: ["MAPS_RECORD", "WEBSITE_PAGE", "LIGHTHOUSE_RUN"] },
      },
      _sum: { quantity: true },
    });

    let mapsCount = 0;
    let crawlPageCount = 0;
    let psiRunCount = 0;

    for (const event of events) {
      const qty = event._sum.quantity ?? 0;
      if (event.kind === "MAPS_RECORD") mapsCount += qty;
      else if (event.kind === "WEBSITE_PAGE") crawlPageCount += qty;
      else if (event.kind === "LIGHTHOUSE_RUN") psiRunCount += qty;
    }

    return { mapsCount, crawlPageCount, psiRunCount };
  }

  /**
   * Authoritative count of successfully generated briefs for an exact Stage 2 batch.
   */
  async getSuccessfulBriefCountForBatch(
    tx: Prisma.TransactionClient,
    organizationId: string,
    batchId: string
  ): Promise<number> {
    // Find all INTERPRET jobs in this batch that reached COMPLETED
    const completedJobs = await tx.job.findMany({
      where: {
        organizationId,
        batchId,
        kind: "INTERPRET",
        status: "COMPLETED",
        leadId: { not: null },
      },
      select: { leadId: true },
    });

    if (completedJobs.length === 0) return 0;

    const leadIds = completedJobs.map((j) => j.leadId as string);

    // Verify a corresponding Brief record with aiStatus = 'COMPLETED' exists
    const validBriefs = await tx.brief.count({
      where: {
        organizationId,
        leadId: { in: leadIds },
        aiStatus: "COMPLETED",
      },
    });

    return validBriefs;
  }

  /**
   * Stale OPEN reservations older than cutoff.
   */
  async findStaleReservations(
    olderThan: Date,
    take = 50,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView[]> {
    const now = new Date();
    const rows = await client.creditReservation.findMany({
      where: {
        status: "OPEN",
        OR: [
          { expiresAt: { lt: now } },
          { expiresAt: null, createdAt: { lt: olderThan } },
        ],
      },
      orderBy: { createdAt: "asc" },
      take,
    });
    return rows.map(toReservationView);
  }

  /**
   * Finds NEEDS_RECONCILIATION reservations for an organization, ordered FIFO by creation.
   */
  async findNeedsReconciliationReservations(
    tx: Prisma.TransactionClient,
    organizationId: string
  ): Promise<CreditReservationView[]> {
    const rows = await tx.creditReservation.findMany({
      where: {
        organizationId,
        status: "NEEDS_RECONCILIATION",
        uncovered: { gt: 0 },
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(toReservationView);
  }

  /**
   * Sum of uncovered credits across all NEEDS_RECONCILIATION reservations for an organization.
   */
  async sumUncoveredReconciliation(
    client: DbClient,
    organizationId: string
  ): Promise<number> {
    const result = await client.creditReservation.aggregate({
      where: {
        organizationId,
        status: "NEEDS_RECONCILIATION",
      },
      _sum: { uncovered: true },
    });
    return result._sum.uncovered ?? 0;
  }

  /**
   * Returns current calendar-month Maps record usage and limit for an organization.
   */
  async getMonthlyMapsQuota(
    organizationId: string,
    now = new Date(),
    client: DbClient = this.prisma
  ): Promise<{ used: number; limit: number }> {
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [usageAgg, org] = await Promise.all([
      client.usageEvent.aggregate({
        where: {
          organizationId,
          kind: "MAPS_RECORD",
          createdAt: { gte: startOfMonth },
        },
        _sum: { quantity: true },
      }),
      client.organization.findUnique({
        where: { id: organizationId },
        select: { mapsRecordLimit: true },
      }),
    ]);

    return {
      used: usageAgg._sum.quantity ?? 0,
      limit: org?.mapsRecordLimit ?? 1000,
    };
  }

  /**
   * Counts leads eligible for Stage 2 brief generation (pre-flight estimation).
   * Verifies campaign ownership by organizationId.
   */
  async countEligibleLeadsForBriefs(
    organizationId: string,
    campaignId: string,
    leadIds: string[],
    force = false,
    client: DbClient = this.prisma
  ): Promise<number> {
    return client.campaignLead.count({
      where: {
        id: { in: leadIds },
        campaignId,
        campaign: { organizationId },
        auditStatus: { in: ["COMPLETED", "PARTIALLY_COMPLETED"] },
        ...(force ? {} : { aiStatus: { not: "COMPLETED" } }),
      },
    });
  }

  /**
   * Counts eligible leads and per-tool runs for Level 2 technical audit pre-flight estimation.
   * When `retryFailedOnly` is true, skips any tool whose module(s) already reached COMPLETED.
   */
  async countAuditableLeadsAndTools(
    organizationId: string,
    campaignId: string,
    leadIds: string[],
    tools: ("CRAWL" | "PERFORMANCE")[],
    retryFailedOnly = false,
    client: DbClient = this.prisma
  ): Promise<{ eligibleLeadCount: number; crawlCount: number; psiCount: number }> {
    const dedupedIds = [...new Set(leadIds)];
    if (dedupedIds.length === 0) {
      return { eligibleLeadCount: 0, crawlCount: 0, psiCount: 0 };
    }

    const leads = await client.campaignLead.findMany({
      where: {
        id: { in: dedupedIds },
        campaignId,
        campaign: { organizationId },
        auditStatus: { notIn: ["QUEUED", "RUNNING", "PENDING"] },
        business: { websiteUrl: { not: null } },
      },
      select: {
        id: true,
        audits: retryFailedOnly
          ? {
              orderBy: { createdAt: "desc" },
              select: { module: true, status: true },
            }
          : false,
      },
    });

    let eligibleLeadCount = 0;
    let crawlCount = 0;
    let psiCount = 0;

    for (const lead of leads) {
      let needsCrawl = tools.includes("CRAWL");
      let needsPsi = tools.includes("PERFORMANCE");

      if (retryFailedOnly && Array.isArray(lead.audits)) {
        const latestByModule = new Map<string, string>();
        for (const audit of lead.audits) {
          if (!latestByModule.has(audit.module)) {
            latestByModule.set(audit.module, audit.status);
          }
        }
        if (needsCrawl) {
          const seoDone = latestByModule.get("TECHNICAL_SEO") === "COMPLETED";
          const expDone = latestByModule.get("WEBSITE_EXPERIENCE") === "COMPLETED";
          if (seoDone && expDone) needsCrawl = false;
        }
        if (needsPsi && latestByModule.get("PERFORMANCE") === "COMPLETED") {
          needsPsi = false;
        }
      }

      if (!needsCrawl && !needsPsi) continue;

      eligibleLeadCount += 1;
      if (needsCrawl) crawlCount += 1;
      if (needsPsi) psiCount += 1;
    }

    return { eligibleLeadCount, crawlCount, psiCount };
  }

  /**
   * Lists active credit packs sorted by sortOrder.
   */
  async listActivePacks(client: DbClient = this.prisma): Promise<CreditPackView[]> {
    const rows = await client.creditPack.findMany({
      where: { active: true },
      orderBy: { sortOrder: "asc" },
      select: {
        id: true,
        code: true,
        name: true,
        credits: true,
        priceCents: true,
        currency: true,
        sortOrder: true,
      },
    });
    return rows.map(toPackView);
  }

  /**
   * Paginated ledger history for an organization.
   */
  async listLedgerPaginated(
    organizationId: string,
    opts: { limit: number; offset: number },
    client: DbClient = this.prisma
  ): Promise<{ items: CreditLedgerView[]; total: number }> {
    const [items, total] = await Promise.all([
      client.creditLedger.findMany({
        where: { organizationId },
        orderBy: { createdAt: "desc" },
        take: opts.limit,
        skip: opts.offset,
      }),
      client.creditLedger.count({ where: { organizationId } }),
    ]);
    return { items: items.map(toLedgerView), total };
  }

  isUniqueViolation(err: unknown): boolean {
    return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
  }

  // -------------------------------------------------------------------------
  // Phase D — Individual Lead-Level Reservation Item Methods
  // -------------------------------------------------------------------------

  async createReservationItems(
    tx: Prisma.TransactionClient,
    items: CreateReservationItemInput[]
  ): Promise<void> {
    if (items.length === 0) return;
    await tx.creditReservationItem.createMany({
      data: items.map((item) => ({
        reservationId: item.reservationId,
        leadId: item.leadId,
        jobId: item.jobId ?? null,
        kind: item.kind ?? "INTERPRET",
        credits: item.credits,
        status: "PENDING",
      })),
      skipDuplicates: true,
    });
  }

  async findReservationItem(
    client: DbClient,
    reservationId: string,
    leadId: string,
    kind: JobKind = "INTERPRET"
  ): Promise<CreditReservationItemView | null> {
    return client.creditReservationItem.findUnique({
      where: {
        reservationId_leadId_kind: { reservationId, leadId, kind },
      },
    });
  }

  async updateReservationItem(
    tx: Prisma.TransactionClient,
    itemId: string,
    data: {
      status: CreditReservationItemStatus;
      settledAt?: Date | null;
      jobId?: string | null;
    }
  ): Promise<CreditReservationItemView> {
    return tx.creditReservationItem.update({
      where: { id: itemId },
      data,
    });
  }

  async countPendingReservationItems(
    client: DbClient,
    reservationId: string
  ): Promise<number> {
    return client.creditReservationItem.count({
      where: {
        reservationId,
        status: "PENDING",
      },
    });
  }

  async countReservationItems(
    client: DbClient,
    reservationId: string
  ): Promise<number> {
    return client.creditReservationItem.count({
      where: { reservationId },
    });
  }

  async findPendingReservationItems(
    client: DbClient,
    reservationId: string
  ): Promise<CreditReservationItemView[]> {
    return client.creditReservationItem.findMany({
      where: {
        reservationId,
        status: "PENDING",
      },
      orderBy: { createdAt: "asc" },
    });
  }
}
