import { Prisma, PrismaClient, ReservationStatus } from "@prisma/client";
import {
  CreditAccountView,
  CreditLedgerView,
  CreditReservationView,
  ReserveCreditInput,
} from "./credit.types";

export type DbClient = PrismaClient | Prisma.TransactionClient;

export class CreditRepository {
  constructor(public readonly prisma: PrismaClient) {}

  async getAccount(organizationId: string, client: DbClient = this.prisma): Promise<CreditAccountView | null> {
    return client.creditAccount.findUnique({
      where: { organizationId },
    });
  }

  /**
   * Acquire a PostgreSQL row-level lock on the organization's credit wallet.
   * Any concurrent transaction attempting to read or update this account FOR UPDATE
   * will block until this transaction commits or rolls back.
   */
  async getAccountForUpdate(tx: Prisma.TransactionClient, organizationId: string): Promise<CreditAccountView | null> {
    const rows = await tx.$queryRaw<CreditAccountView[]>`
      SELECT "id", "organizationId", "balance", "reserved", "lifetimeGranted", "isFrozen", "frozenAt", "updatedAt"
      FROM "credit_account"
      WHERE "organizationId" = ${organizationId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async findReservationByKey(
    idempotencyKey: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    return client.creditReservation.findUnique({
      where: { idempotencyKey },
    });
  }

  async findReservationById(
    reservationId: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    return client.creditReservation.findUnique({
      where: { id: reservationId },
    });
  }

  async findActiveReservationForRun(
    organizationId: string,
    campaignId: string,
    runId: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    return client.creditReservation.findFirst({
      where: {
        organizationId,
        campaignId,
        runId,
        status: "OPEN",
      },
    });
  }

  async findActiveReservationForBatch(
    organizationId: string,
    campaignId: string,
    batchId: string,
    client: DbClient = this.prisma
  ): Promise<CreditReservationView | null> {
    return client.creditReservation.findFirst({
      where: {
        organizationId,
        campaignId,
        batchId,
        status: "OPEN",
      },
    });
  }

  async createReservation(
    tx: Prisma.TransactionClient,
    input: ReserveCreditInput
  ): Promise<CreditReservationView> {
    return tx.creditReservation.create({
      data: {
        organizationId: input.organizationId,
        idempotencyKey: input.idempotencyKey,
        estimated: input.estimatedCredits,
        status: "OPEN",
        campaignId: input.campaignId,
        jobId: input.jobId,
        runId: input.runId,
        batchId: input.batchId,
      },
    });
  }

  async updateReservation(
    tx: Prisma.TransactionClient,
    reservationId: string,
    data: { status?: ReservationStatus; captured?: number }
  ): Promise<CreditReservationView> {
    return tx.creditReservation.update({
      where: { id: reservationId },
      data,
    });
  }

  async updateAccount(
    tx: Prisma.TransactionClient,
    organizationId: string,
    data: {
      balance?: number;
      reserved?: number;
      lifetimeGranted?: number;
      isFrozen?: boolean;
      frozenAt?: Date | null;
    }
  ): Promise<CreditAccountView> {
    return tx.creditAccount.update({
      where: { organizationId },
      data,
    });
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
    return tx.creditLedger.create({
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
  }

  async getLedgerSum(organizationId: string, client: DbClient = this.prisma): Promise<number> {
    const aggregate = await client.creditLedger.aggregate({
      where: { organizationId },
      _sum: { amount: true },
    });
    return aggregate._sum.amount ?? 0;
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
    return client.creditReservation.findMany({
      where: {
        status: "OPEN",
        createdAt: { lt: olderThan },
      },
      orderBy: { createdAt: "asc" },
      take,
    });
  }

  /**
   * Settles Stage 1 reservation inside an existing database transaction client.
   * Guarantees atomic campaign completion and credit settlement.
   */
  async settleStage1InTx(
    tx: Prisma.TransactionClient,
    params: {
      organizationId: string;
      campaignId: string;
      runId: string;
    }
  ): Promise<CreditReservationView | null> {
    const reservation = await tx.creditReservation.findFirst({
      where: {
        organizationId: params.organizationId,
        campaignId: params.campaignId,
        runId: params.runId,
        status: "OPEN",
      },
    });

    if (!reservation) {
      return null;
    }

    const account = await this.getAccountForUpdate(tx, params.organizationId);
    if (!account) return null;

    const usage = await this.getUsageCountsForRun(tx, params.organizationId, params.runId);
    const actualCredits =
      usage.mapsCount * 1 + usage.crawlPageCount * 1 + usage.psiRunCount * 2;

    let newBalance = account.balance;
    const newReserved = account.reserved - reservation.estimated;
    let isFrozen = account.isFrozen;
    let frozenAt = account.frozenAt;

    if (actualCredits <= reservation.estimated) {
      const unused = reservation.estimated - actualCredits;
      newBalance += unused;
    } else {
      const overage = actualCredits - reservation.estimated;
      newBalance -= overage;
      if (newBalance < 0 && !isFrozen) {
        isFrozen = true;
        frozenAt = new Date();
      }
    }

    await this.updateAccount(tx, params.organizationId, {
      balance: newBalance,
      reserved: newReserved,
      isFrozen,
      frozenAt,
    });

    const updatedReservation = await this.updateReservation(tx, reservation.id, {
      status: "CAPTURED",
      captured: actualCredits,
    });

    await this.appendLedger(tx, {
      organizationId: params.organizationId,
      kind: "COMMIT",
      amount: -actualCredits,
      balanceAfter: newBalance,
      reason: `Stage 1 settlement for campaign ${params.campaignId} run ${params.runId} (${usage.mapsCount} maps, ${usage.crawlPageCount} crawl pages, ${usage.psiRunCount} PSI runs)`,
      reservationId: reservation.id,
    });

    return updatedReservation;
  }

  isUniqueViolation(err: unknown): boolean {
    return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
  }
}
