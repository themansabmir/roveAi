import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "@core/errors";
import { logger } from "@core/logger";
import { CreditRepository } from "./credit.repository";
import {
  CREDIT_RATES,
  CreditAccountView,
  CreditReservationView,
  CommitCreditInput,
  GrantCreditInput,
  ReleaseCreditInput,
  ReserveCreditInput,
  Stage1SettlementResult,
  Stage2SettlementResult,
  validateNonNegativeInteger,
  validatePositiveInteger,
} from "./credit.types";
import { DISPATCH_LEASE_MS } from "@features/jobs/job-dispatcher";

export class CreditService {
  constructor(private readonly repository: CreditRepository) {}

  /**
   * Reserves credits for an upcoming asynchronous operation.
   * Atomic, row-locked, and idempotent by idempotencyKey.
   */
  async reserve(input: ReserveCreditInput): Promise<CreditReservationView> {
    validatePositiveInteger(input.estimatedCredits, "estimatedCredits");

    // Fast idempotency check before opening transaction
    const existing = await this.repository.findReservationByKey(input.idempotencyKey);
    if (existing) {
      if (existing.status === "OPEN" || existing.status === "CAPTURED") {
        return existing;
      }
      throw new ConflictError(
        `Reservation "${input.idempotencyKey}" is already ${existing.status.toLowerCase()} and cannot be reused.`
      );
    }

    try {
      return await this.repository.prisma.$transaction(
        async (tx) => {
          // Re-check under lock in case of concurrent execution
          const existingInTx = await this.repository.findReservationByKey(input.idempotencyKey, tx);
          if (existingInTx) {
            if (existingInTx.status === "OPEN" || existingInTx.status === "CAPTURED") {
              return existingInTx;
            }
            throw new ConflictError(
              `Reservation "${input.idempotencyKey}" is already ${existingInTx.status.toLowerCase()} and cannot be reused.`
            );
          }

          // Lock the organization wallet row
          const account = await this.repository.getAccountForUpdate(tx, input.organizationId);
          if (!account) {
            throw new NotFoundError("Credit account not found for organization.");
          }

          if (account.isFrozen) {
            throw new ForbiddenError(
              "Credit account is frozen due to outstanding negative balance. Please purchase credits to unfreeze."
            );
          }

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

          const reservation = await this.repository.createReservation(tx, input);

          await this.repository.appendLedger(tx, {
            organizationId: input.organizationId,
            kind: "RESERVE",
            amount: 0,
            balanceAfter: newBalance,
            reason: `Reserved ${input.estimatedCredits} credits for run/batch ${input.runId ?? input.batchId ?? input.idempotencyKey}`,
            reservationId: reservation.id,
          });

          return reservation;
        },
        { timeout: 10000 }
      );
    } catch (err) {
      // Gracefully handle P2002 unique constraint race if two concurrent requests raced
      if (this.repository.isUniqueViolation(err)) {
        const winning = await this.repository.findReservationByKey(input.idempotencyKey);
        if (winning) return winning;
      }
      throw err;
    }
  }

  /**
   * Commits actual credit consumption against an OPEN reservation.
   * Debits the actual consumed credits, returns any unused reservation,
   * handles exceptional overage, and maintains the ledger invariant SUM(ledger) = balance + reserved.
   */
  async commit(input: CommitCreditInput): Promise<CreditReservationView> {
    validateNonNegativeInteger(input.actualCredits, "actualCredits");

    return this.repository.prisma.$transaction(
      async (tx) => {
        const account = await this.repository.getAccountForUpdate(tx, input.organizationId);
        if (!account) throw new NotFoundError("Credit account not found.");

        const reservation = await this.repository.findReservationById(input.reservationId, tx);
        if (!reservation) throw new NotFoundError("Credit reservation not found.");

        if (reservation.status === "CAPTURED") {
          return reservation; // Idempotent return
        }

        if (reservation.status !== "OPEN") {
          throw new ConflictError(
            `Cannot commit against reservation ${reservation.id} in status ${reservation.status}.`
          );
        }

        let newBalance = account.balance;
        const newReserved = account.reserved - reservation.estimated;
        let isFrozen = account.isFrozen;
        let frozenAt = account.frozenAt;

        if (input.actualCredits <= reservation.estimated) {
          // Under-consumption or exact match: refund unused reservation
          const unused = reservation.estimated - input.actualCredits;
          newBalance += unused;
        } else {
          // Exceptional overage: debit extra amount from available balance
          const overage = input.actualCredits - reservation.estimated;
          newBalance -= overage;
          if (newBalance < 0 && !isFrozen) {
            isFrozen = true;
            frozenAt = new Date();
            logger.warn(
              { organizationId: input.organizationId, balance: newBalance, overage },
              "Credit account balance became negative; account frozen."
            );
          }
        }

        await this.repository.updateAccount(tx, input.organizationId, {
          balance: newBalance,
          reserved: newReserved,
          isFrozen,
          frozenAt,
        });

        const updatedReservation = await this.repository.updateReservation(tx, reservation.id, {
          status: "CAPTURED",
          captured: input.actualCredits,
        });

        await this.repository.appendLedger(tx, {
          organizationId: input.organizationId,
          kind: "COMMIT",
          amount: -input.actualCredits,
          balanceAfter: newBalance,
          reason: input.reason,
          reservationId: reservation.id,
          usageEventId: input.usageEventId ?? null,
        });

        return updatedReservation;
      },
      { timeout: 10000 }
    );
  }

  /**
   * Releases an OPEN reservation, returning the full estimated credits to balance.
   */
  async release(input: ReleaseCreditInput): Promise<CreditReservationView> {
    return this.repository.prisma.$transaction(
      async (tx) => {
        const account = await this.repository.getAccountForUpdate(tx, input.organizationId);
        if (!account) throw new NotFoundError("Credit account not found.");

        const reservation = await this.repository.findReservationById(input.reservationId, tx);
        if (!reservation) throw new NotFoundError("Credit reservation not found.");

        if (reservation.status === "RELEASED") {
          return reservation;
        }

        if (reservation.status !== "OPEN") {
          throw new ConflictError(
            `Cannot release reservation ${reservation.id} in status ${reservation.status}.`
          );
        }

        const newBalance = account.balance + reservation.estimated;
        const newReserved = account.reserved - reservation.estimated;

        await this.repository.updateAccount(tx, input.organizationId, {
          balance: newBalance,
          reserved: newReserved,
        });

        const updated = await this.repository.updateReservation(tx, reservation.id, {
          status: "RELEASED",
        });

        await this.repository.appendLedger(tx, {
          organizationId: input.organizationId,
          kind: "RELEASE",
          amount: 0,
          balanceAfter: newBalance,
          reason: input.reason,
          reservationId: reservation.id,
        });

        return updated;
      },
      { timeout: 10000 }
    );
  }

  /**
   * Grants credits (admin bonus or package purchase) to an organization.
   * Unfreezes account automatically if balance becomes non-negative.
   */
  async grant(input: GrantCreditInput): Promise<CreditAccountView> {
    validatePositiveInteger(input.amount, "amount");

    return this.repository.prisma.$transaction(
      async (tx) => {
        const account = await this.repository.getAccountForUpdate(tx, input.organizationId);
        if (!account) throw new NotFoundError("Credit account not found.");

        const newBalance = account.balance + input.amount;
        const newLifetimeGranted = account.lifetimeGranted + input.amount;
        let isFrozen = account.isFrozen;
        let frozenAt = account.frozenAt;

        if (isFrozen && newBalance >= 0) {
          isFrozen = false;
          frozenAt = null;
          logger.info(
            { organizationId: input.organizationId, newBalance },
            "Credit account restored to positive balance; unfrozen."
          );
        }

        const updated = await this.repository.updateAccount(tx, input.organizationId, {
          balance: newBalance,
          lifetimeGranted: newLifetimeGranted,
          isFrozen,
          frozenAt,
        });

        await this.repository.appendLedger(tx, {
          organizationId: input.organizationId,
          kind: input.isPurchase ? "PURCHASE" : "GRANT",
          amount: input.amount,
          balanceAfter: newBalance,
          reason: input.reason,
          paymentId: input.paymentId ?? null,
        });

        return updated;
      },
      { timeout: 10000 }
    );
  }

  /**
   * Settles Stage 1 reservation based on actual billable usage counts for the exact runId.
   */
  async settleStage1(params: {
    organizationId: string;
    campaignId: string;
    runId: string;
  }): Promise<Stage1SettlementResult | null> {
    const reservation = await this.repository.findActiveReservationForRun(
      params.organizationId,
      params.campaignId,
      params.runId
    );
    if (!reservation) {
      logger.info({ params }, "CreditService.settleStage1: No OPEN reservation found for run");
      return null;
    }

    const usage = await this.repository.getUsageCountsForRun(
      this.repository.prisma,
      params.organizationId,
      params.runId
    );

    const actualCredits =
      usage.mapsCount * CREDIT_RATES.MAPS_RECORD +
      usage.crawlPageCount * CREDIT_RATES.WEBSITE_PAGE +
      usage.psiRunCount * CREDIT_RATES.LIGHTHOUSE_RUN;

    const committed = await this.commit({
      organizationId: params.organizationId,
      reservationId: reservation.id,
      actualCredits,
      reason: `Stage 1 settlement for campaign ${params.campaignId} run ${params.runId} (${usage.mapsCount} maps, ${usage.crawlPageCount} crawl pages, ${usage.psiRunCount} PSI runs)`,
    });

    const refundedCredits = Math.max(0, reservation.estimated - actualCredits);

    return {
      reservation: committed,
      actualCredits,
      breakdown: usage,
      refundedCredits,
    };
  }

  /**
   * Settles Stage 2 reservation based on successful brief count for the exact batchId.
   */
  async settleStage2(params: {
    organizationId: string;
    campaignId: string;
    batchId: string;
  }): Promise<Stage2SettlementResult | null> {
    const reservation = await this.repository.findActiveReservationForBatch(
      params.organizationId,
      params.campaignId,
      params.batchId
    );
    if (!reservation) {
      logger.info({ params }, "CreditService.settleStage2: No OPEN reservation found for batch");
      return null;
    }

    const successfulBriefs = await this.repository.getSuccessfulBriefCountForBatch(
      this.repository.prisma,
      params.organizationId,
      params.batchId
    );

    const actualCredits = successfulBriefs * CREDIT_RATES.BRIEF;

    const committed = await this.commit({
      organizationId: params.organizationId,
      reservationId: reservation.id,
      actualCredits,
      reason: `Stage 2 settlement for batch ${params.batchId} (${successfulBriefs} successful briefs @ 5 credits)`,
    });

    const refundedCredits = Math.max(0, reservation.estimated - actualCredits);

    return {
      reservation: committed,
      actualCredits,
      successfulBriefs,
      refundedCredits,
    };
  }

  /**
   * Sweeps and recovers OPEN reservations older than 24 hours.
   * Protects genuinely active work by inspecting lease timestamps and campaign lifecycle.
   */
  async recoverStaleReservations(olderThanHours = 24): Promise<{ recoveredCount: number }> {
    const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
    const staleCandidates = await this.repository.findStaleReservations(cutoff);

    let recoveredCount = 0;
    const now = new Date();
    const activeLeaseCutoff = new Date(Date.now() - DISPATCH_LEASE_MS);

    for (const res of staleCandidates) {
      // Check associated jobs if runId is present
      if (res.runId) {
        const activeJobs = await this.repository.prisma.job.findMany({
          where: {
            AND: [
              { OR: [{ id: res.runId }, { campaignId: res.campaignId ?? undefined }] },
              {
                OR: [
                  // 1. Worker actively executing
                  { status: "PROCESSING", updatedAt: { gte: new Date(Date.now() - 10 * 60 * 1000) } },
                  // 2. Dispatcher lease active
                  { status: "PENDING", dispatchLockedAt: { gte: activeLeaseCutoff } },
                  // 3. In future retry backoff
                  { status: "PENDING", nextDispatchAt: { gt: now } },
                ],
              },
            ],
          },
        });

        if (activeJobs.length > 0) {
          logger.info(
            { reservationId: res.id, runId: res.runId },
            "Stale sweeper: reservation has active jobs; skipping recovery."
          );
          continue;
        }
      }

      // Check batch jobs if batchId is present
      if (res.batchId) {
        const activeBatchJobs = await this.repository.prisma.job.findMany({
          where: {
            batchId: res.batchId,
            status: { in: ["PENDING", "PROCESSING"] },
          },
        });

        if (activeBatchJobs.length > 0) {
          logger.info(
            { reservationId: res.id, batchId: res.batchId },
            "Stale sweeper: batch reservation has active jobs; skipping recovery."
          );
          continue;
        }
      }

      // Safe to recover
      try {
        await this.release({
          organizationId: res.organizationId,
          reservationId: res.id,
          reason: `Stale reservation recovered (> ${olderThanHours}h abandoned)`,
        });
        recoveredCount++;
        logger.info(
          { reservationId: res.id, organizationId: res.organizationId },
          "Stale sweeper: recovered abandoned reservation."
        );
      } catch (err) {
        logger.error({ err, reservationId: res.id }, "Failed to recover stale reservation");
      }
    }

    return { recoveredCount };
  }
}
