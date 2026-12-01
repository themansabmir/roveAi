import {
  ConflictError,
  InternalServerError,
  NotFoundError,
  PaymentRequiredError,
} from "@core/errors";
import { logger } from "@core/logger";
import { JobKind, Prisma } from "@prisma/client";
import { CreditRepository } from "./credit.repository";
import {
  BalanceView,
  CREDIT_RATES,
  CreditAccountView,
  CreditPackView,
  CreditReservationView,
  CommitCreditInput,
  DiscoverySettlementResult,
  GrantCreditInput,
  PaginatedLedgerView,
  ReleaseCreditInput,
  ReserveCreditInput,
  Stage1SettlementResult,
  Stage2ItemReleaseInput,
  Stage2ItemSettlementInput,
  Stage2ItemSettlementResult,
  Stage2SettlementResult,
  Stage1EstimationView,
  Stage2EstimationView,
  DiscoveryEstimationView,
  AuditEstimationView,
  AuditToolKind,
  estimateStage1Cost,
  estimateStage2Cost,
  estimateDiscoveryCost,
  estimateAuditCost,
  computePreflightStatus,
  validateNonNegativeInteger,
  validatePositiveInteger,
} from "./credit.types";
import { DISPATCH_LEASE_MS } from "@features/jobs/job-dispatcher";
import { loadConfig } from "@core/config";

export class CreditService {
  constructor(private readonly repository: CreditRepository) {}

  // ---------------------------------------------------------------------------
  // Billing Read APIs
  // ---------------------------------------------------------------------------

  /** Returns the balance summary for an organization. */
  async getBalance(organizationId: string): Promise<BalanceView> {
    const account = await this.repository.getAccount(organizationId);
    if (!account) {
      throw new InternalServerError(
        `Credit account not found for organization ${organizationId}. This indicates a workspace initialization error.`
      );
    }
    return {
      balance: account.balance,
      reserved: account.reserved,
      lifetimeGranted: account.lifetimeGranted,
    };
  }

  /** Lists active credit packs. */
  async listPacks(): Promise<CreditPackView[]> {
    return this.repository.listActivePacks();
  }

  /** Returns paginated ledger history for an organization. */
  async getLedger(
    organizationId: string,
    query: { limit: number; offset: number }
  ): Promise<PaginatedLedgerView> {
    const { items, total } = await this.repository.listLedgerPaginated(
      organizationId,
      query
    );
    return { items, total, limit: query.limit, offset: query.offset };
  }

  // ---------------------------------------------------------------------------
  // Pre-flight Estimation APIs (Phase B)
  // ---------------------------------------------------------------------------

  /**
   * Estimates Stage 1 (Discovery + Audit) credit cost and checks wallet sufficiency.
   */
  async estimateStage1(
    organizationId: string,
    input: { maxLeads: number }
  ): Promise<Stage1EstimationView> {
    validatePositiveInteger(input.maxLeads, "maxLeads");

    const account = await this.repository.getAccount(organizationId);
    if (!account) {
      throw new InternalServerError(
        `Credit account not found for organization ${organizationId}. This indicates a workspace initialization error.`
      );
    }

    const [uncoveredCredits, quota] = await Promise.all([
      this.repository.sumUncoveredReconciliation(
        this.repository.prisma,
        organizationId
      ),
      this.repository.getMonthlyMapsQuota(organizationId),
    ]);

    const config = loadConfig();
    const estimation = estimateStage1Cost({
      maxLeads: input.maxLeads,
      maxPages: config.CRAWL_MAX_PAGES,
    });

    const preflight = computePreflightStatus({
      estimatedCredits: estimation.totalCredits,
      availableCredits: account.balance,
      uncoveredCredits,
    });

    const quotaRemaining = Math.max(0, quota.limit - quota.used);
    const quotaSufficient = quota.used + input.maxLeads <= quota.limit;

    return {
      estimation,
      preflight,
      quota: {
        limit: quota.limit,
        used: quota.used,
        remaining: quotaRemaining,
        requested: input.maxLeads,
        sufficient: quotaSufficient,
      },
    };
  }

  /**
   * Estimates Stage 2 (AI Brief Generation) credit cost for eligible leads
   * and checks wallet sufficiency.
   */
  async estimateStage2(
    organizationId: string,
    input: { campaignId: string; leadIds: string[]; force?: boolean }
  ): Promise<Stage2EstimationView> {
    const account = await this.repository.getAccount(organizationId);
    if (!account) {
      throw new InternalServerError(
        `Credit account not found for organization ${organizationId}. This indicates a workspace initialization error.`
      );
    }

    const [eligibleLeadCount, uncoveredCredits] = await Promise.all([
      this.repository.countEligibleLeadsForBriefs(
        organizationId,
        input.campaignId,
        input.leadIds,
        input.force ?? false
      ),
      this.repository.sumUncoveredReconciliation(
        this.repository.prisma,
        organizationId
      ),
    ]);

    const estimation = estimateStage2Cost({ eligibleLeadCount });
    const preflight = computePreflightStatus({
      estimatedCredits: estimation.totalCredits,
      availableCredits: account.balance,
      uncoveredCredits,
    });

    return { estimation, preflight };
  }

  /**
   * Level 1 Pre-flight: Estimates Discovery-only credit cost (1 credit/lead)
   * and checks wallet sufficiency + monthly Maps quota.
   */
  async estimateDiscovery(
    organizationId: string,
    input: { maxLeads: number }
  ): Promise<DiscoveryEstimationView> {
    validatePositiveInteger(input.maxLeads, "maxLeads");

    const account = await this.repository.getAccount(organizationId);
    if (!account) {
      throw new InternalServerError(
        `Credit account not found for organization ${organizationId}. This indicates a workspace initialization error.`
      );
    }

    const [uncoveredCredits, quota] = await Promise.all([
      this.repository.sumUncoveredReconciliation(
        this.repository.prisma,
        organizationId
      ),
      this.repository.getMonthlyMapsQuota(organizationId),
    ]);

    const estimation = estimateDiscoveryCost({ maxLeads: input.maxLeads });
    const preflight = computePreflightStatus({
      estimatedCredits: estimation.totalCredits,
      availableCredits: account.balance,
      uncoveredCredits,
    });

    const quotaRemaining = Math.max(0, quota.limit - quota.used);
    const quotaSufficient = quota.used + input.maxLeads <= quota.limit;

    return {
      estimation,
      preflight,
      quota: {
        limit: quota.limit,
        used: quota.used,
        remaining: quotaRemaining,
        requested: input.maxLeads,
        sufficient: quotaSufficient,
      },
    };
  }

  /**
   * Level 2 Pre-flight: Estimates selective Technical Audit credit cost
   * (Crawl = 1 cr/lead, PSI = 2 cr/lead, optional Brief = 5 cr/lead)
   * and checks wallet sufficiency.
   */
  async estimateAudit(
    organizationId: string,
    input: {
      campaignId: string;
      leadIds: string[];
      tools?: AuditToolKind[];
      retryFailedOnly?: boolean;
      generateAiBrief?: boolean;
      topNBriefsCount?: number;
    }
  ): Promise<AuditEstimationView> {
    const account = await this.repository.getAccount(organizationId);
    if (!account) {
      throw new InternalServerError(
        `Credit account not found for organization ${organizationId}. This indicates a workspace initialization error.`
      );
    }

    const tools = input.tools ?? ["CRAWL", "PERFORMANCE"];
    const retryFailedOnly = input.retryFailedOnly ?? false;

    const [{ eligibleLeadCount, crawlCount, psiCount }, uncoveredCredits] =
      await Promise.all([
        this.repository.countAuditableLeadsAndTools(
          organizationId,
          input.campaignId,
          input.leadIds,
          tools,
          retryFailedOnly
        ),
        this.repository.sumUncoveredReconciliation(
          this.repository.prisma,
          organizationId
        ),
      ]);

    const aiBriefCount = input.generateAiBrief
      ? input.topNBriefsCount !== undefined
        ? Math.min(input.topNBriefsCount, eligibleLeadCount)
        : eligibleLeadCount
      : 0;

    const estimation = estimateAuditCost({
      leadCount: eligibleLeadCount,
      tools,
      crawlCount,
      psiCount,
      aiBriefCount,
    });

    const preflight = computePreflightStatus({
      estimatedCredits: estimation.totalCredits,
      availableCredits: account.balance,
      uncoveredCredits,
    });

    return { estimation, preflight };
  }

  // ---------------------------------------------------------------------------
  // Core Credit Operations
  // ---------------------------------------------------------------------------

  /**
   * Reserves credits inside an EXISTING Prisma transaction.
   *
   * Callers must have already locked the wallet row via
   * `repository.getAccountForUpdate(tx, orgId)` before invoking this.
   * This enables atomic "reserve + create job" flows where both
   * the reservation and the job live inside the same transaction.
   *
   * Ordering (caller supplies the locked account):
   * 1. Idempotency check
   * 2. Reconciliation check
   * 3. Balance check
   * 4. Mutate (debit balance, increment reserved, create reservation, append ledger)
   */
  async reserveInTx(
    tx: Prisma.TransactionClient,
    account: CreditAccountView,
    input: ReserveCreditInput
  ): Promise<CreditReservationView> {
    validatePositiveInteger(input.estimatedCredits, "estimatedCredits");

    // 1. Idempotency check under lock
    const existing = await this.repository.findReservationByKey(input.idempotencyKey, tx);
    if (existing) {
      if (existing.status === "OPEN" || existing.status === "CAPTURED") {
        return existing;
      }
      throw new ConflictError(
        `Reservation "${input.idempotencyKey}" is already ${existing.status.toLowerCase()} and cannot be reused.`
      );
    }

    // 2. Reconciliation check
    const totalUncovered = await this.repository.sumUncoveredReconciliation(tx, input.organizationId);
    if (totalUncovered > 0) {
      throw new PaymentRequiredError(
        `Cannot reserve credits: ${totalUncovered} uncovered credits from previous operations require reconciliation. Please purchase credits to resolve.`,
        { required: totalUncovered, available: account.balance, shortfall: totalUncovered }
      );
    }

    // 3. Balance check
    if (account.balance < input.estimatedCredits) {
      throw new PaymentRequiredError(
        `Insufficient credit balance. Required: ${input.estimatedCredits}, Available: ${account.balance}.`,
        {
          required: input.estimatedCredits,
          available: account.balance,
          shortfall: input.estimatedCredits - account.balance,
        }
      );
    }

    // 4. Mutate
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
  }

  /**
   * Reserves credits for an upcoming asynchronous operation.
   * Atomic, row-locked, and idempotent by idempotencyKey.
   *
   * Wraps `reserveInTx` in its own transaction with wallet-first locking.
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
          // Lock the organization wallet row FIRST (wallet-first locking order)
          const account = await this.repository.getAccountForUpdate(tx, input.organizationId);
          if (!account) {
            throw new InternalServerError(
              `Credit account not found for organization ${input.organizationId}. This indicates a workspace initialization error.`
            );
          }

          return this.reserveInTx(tx, account, input);
        },
        { maxWait: 10000, timeout: 15000 }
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
   * Debits the actual consumed credits, returns any unused reservation.
   *
   * Three-case overconsumption logic:
   * 1. actual <= estimated: refund unused portion.
   * 2. actual > estimated, overage covered by available balance: debit extra.
   * 3. actual > estimated, overage NOT fully covered: collect what's available,
   *    record the uncovered amount, set status to NEEDS_RECONCILIATION.
   */
  async commit(input: CommitCreditInput): Promise<CreditReservationView> {
    validateNonNegativeInteger(input.actualCredits, "actualCredits");

    return this.repository.prisma.$transaction(
      async (tx) => {
        // Wallet-first locking order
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

        // Cross-tenant guard
        if (reservation.organizationId !== input.organizationId) {
          throw new ConflictError("Reservation does not belong to this organization.");
        }

        let newBalance = account.balance;
        const newReserved = account.reserved - reservation.estimated;
        let finalStatus: "CAPTURED" | "NEEDS_RECONCILIATION" = "CAPTURED";
        let uncovered = 0;
        let collectedCredits = input.actualCredits;

        // Negative-reserved invariant guard
        if (newReserved < 0) {
          logger.error(
            { organizationId: input.organizationId, reserved: account.reserved, estimated: reservation.estimated },
            "Invariant violation: reserved would go negative on commit"
          );
        }

        if (input.actualCredits <= reservation.estimated) {
          // Case 1: Under-consumption or exact match — refund unused reservation
          const unused = reservation.estimated - input.actualCredits;
          newBalance += unused;
        } else {
          // Overage scenario
          const overage = input.actualCredits - reservation.estimated;

          if (overage <= account.balance) {
            // Case 2: Overage fully covered by available balance
            newBalance -= overage;
          } else {
            // Case 3: Overage exceeds available balance — NEEDS_RECONCILIATION
            const collected = account.balance; // take everything available
            uncovered = overage - collected;
            newBalance = 0; // drain to zero, never negative
            collectedCredits = reservation.estimated + collected;
            finalStatus = "NEEDS_RECONCILIATION";

            logger.warn(
              { organizationId: input.organizationId, overage, collected, uncovered },
              "Overconsumption exceeds available balance. Reservation set to NEEDS_RECONCILIATION."
            );
          }
        }

        await this.repository.updateAccount(tx, input.organizationId, {
          balance: newBalance,
          reserved: Math.max(newReserved, 0),
        });

        const updatedReservation = await this.repository.updateReservation(tx, reservation.id, {
          status: finalStatus,
          captured: collectedCredits,
          uncovered,
        });

        await this.repository.appendLedger(tx, {
          organizationId: input.organizationId,
          kind: "COMMIT",
          amount: -collectedCredits,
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
        // Wallet-first locking order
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

        // Cross-tenant guard
        if (reservation.organizationId !== input.organizationId) {
          throw new ConflictError("Reservation does not belong to this organization.");
        }

        const newBalance = account.balance + reservation.estimated;
        const newReserved = account.reserved - reservation.estimated;

        // Negative-reserved invariant guard
        if (newReserved < 0) {
          logger.error(
            { organizationId: input.organizationId, reserved: account.reserved, estimated: reservation.estimated },
            "Invariant violation: reserved would go negative on release"
          );
        }

        await this.repository.updateAccount(tx, input.organizationId, {
          balance: newBalance,
          reserved: Math.max(newReserved, 0),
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
   * Settles outstanding NEEDS_RECONCILIATION reservations in FIFO order
   * before making the remaining credits available.
   */
  async grant(input: GrantCreditInput): Promise<CreditAccountView> {
    validatePositiveInteger(input.amount, "amount");

    return this.repository.prisma.$transaction(
      async (tx) => {
        // Wallet-first locking order
        const account = await this.repository.getAccountForUpdate(tx, input.organizationId);
        if (!account) throw new NotFoundError("Credit account not found.");

        let remainingGrant = input.amount;
        let currentBalance = account.balance;
        const newLifetimeGranted = account.lifetimeGranted + input.amount;

        // Record the grant ledger entry first (the grant itself)
        currentBalance += input.amount;

        await this.repository.appendLedger(tx, {
          organizationId: input.organizationId,
          kind: input.isPurchase ? "PURCHASE" : "GRANT",
          amount: input.amount,
          balanceAfter: currentBalance,
          reason: input.reason,
          paymentId: input.paymentId ?? null,
        });

        // FIFO reconciliation: settle uncovered amounts from oldest first
        const reconReservations = await this.repository.findNeedsReconciliationReservations(
          tx,
          input.organizationId
        );

        for (const res of reconReservations) {
          if (remainingGrant <= 0) break;

          const settle = Math.min(remainingGrant, res.uncovered);
          remainingGrant -= settle;
          currentBalance -= settle;

          const newUncovered = res.uncovered - settle;
          const newCaptured = res.captured + settle;
          const newStatus = newUncovered === 0 ? "CAPTURED" as const : "NEEDS_RECONCILIATION" as const;

          await this.repository.updateReservation(tx, res.id, {
            status: newStatus,
            captured: newCaptured,
            uncovered: newUncovered,
          });

          await this.repository.appendLedger(tx, {
            organizationId: input.organizationId,
            kind: "ADJUST",
            amount: -settle,
            balanceAfter: currentBalance,
            reason: `Reconciliation: settled ${settle} uncovered credits for reservation ${res.id}`,
            reservationId: res.id,
          });

          logger.info(
            { reservationId: res.id, settled: settle, remainingUncovered: newUncovered },
            "Grant-based reconciliation: settled uncovered credits"
          );
        }

        const updated = await this.repository.updateAccount(tx, input.organizationId, {
          balance: currentBalance,
          lifetimeGranted: newLifetimeGranted,
        });

        return updated;
      },
      { timeout: 10000 }
    );
  }

  // ---------------------------------------------------------------------------
  // Stage Settlement (called from pipeline workers)
  // ---------------------------------------------------------------------------

  /**
   * Settles Stage 1 reservation inside an existing database transaction client.
   * Guarantees atomic campaign completion and credit settlement.
   * Uses the same three-case overconsumption logic as commit().
   */
  async settleStage1InTx(
    tx: Prisma.TransactionClient,
    params: {
      organizationId: string;
      campaignId: string;
      runId: string;
    }
  ): Promise<CreditReservationView | null> {
    const reservation = await this.repository.findActiveReservationForRun(
      params.organizationId,
      params.campaignId,
      params.runId,
      tx
    );

    if (!reservation) {
      return null;
    }

    // Wallet-first locking — acquire FOR UPDATE on account first
    const account = await this.repository.getAccountForUpdate(tx, params.organizationId);
    if (!account) return null;

    const usage = await this.repository.getUsageCountsForRun(tx, params.organizationId, params.runId);
    const actualCredits =
      usage.mapsCount * CREDIT_RATES.MAPS_RECORD +
      usage.crawlPageCount * CREDIT_RATES.WEBSITE_PAGE +
      usage.psiRunCount * CREDIT_RATES.LIGHTHOUSE_RUN;

    let newBalance = account.balance;
    const newReserved = account.reserved - reservation.estimated;
    let finalStatus: "CAPTURED" | "NEEDS_RECONCILIATION" = "CAPTURED";
    let uncovered = 0;
    let collectedCredits = actualCredits;

    if (actualCredits <= reservation.estimated) {
      // Under-consumption or exact: refund unused portion
      const unused = reservation.estimated - actualCredits;
      newBalance += unused;
    } else {
      const overage = actualCredits - reservation.estimated;

      if (overage <= account.balance) {
        // Overage fully covered
        newBalance -= overage;
      } else {
        // Overage exceeds available — NEEDS_RECONCILIATION
        const collected = account.balance;
        uncovered = overage - collected;
        newBalance = 0;
        collectedCredits = reservation.estimated + collected;
        finalStatus = "NEEDS_RECONCILIATION";

        logger.warn(
          { organizationId: params.organizationId, overage, collected, uncovered },
          "Stage 1 settlement: overconsumption exceeds balance. NEEDS_RECONCILIATION."
        );
      }
    }

    await this.repository.updateAccount(tx, params.organizationId, {
      balance: newBalance,
      reserved: Math.max(newReserved, 0),
    });

    const updatedReservation = await this.repository.updateReservation(tx, reservation.id, {
      status: finalStatus,
      captured: collectedCredits,
      uncovered,
    });

    await this.repository.appendLedger(tx, {
      organizationId: params.organizationId,
      kind: "COMMIT",
      amount: -collectedCredits,
      balanceAfter: newBalance,
      reason: `Stage 1 settlement for campaign ${params.campaignId} run ${params.runId} (${usage.mapsCount} maps, ${usage.crawlPageCount} crawl pages, ${usage.psiRunCount} PSI runs)`,
      reservationId: reservation.id,
    });

    return updatedReservation;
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
    const needsReconciliation = committed.status === "NEEDS_RECONCILIATION";

    return {
      reservation: committed,
      actualCredits,
      breakdown: usage,
      refundedCredits,
      collectedCredits: committed.captured,
      uncoveredCredits: committed.uncovered,
      needsReconciliation,
    };
  }

  /**
   * Level 1 Discovery Settlement:
   * Commits actual MAPS_RECORD usage for the discovery runId (1 credit/lead)
   * and immediately refunds any unused reserved credits. If 0 leads were saved,
   * releases the entire reservation cleanly.
   */
  async settleDiscovery(params: {
    organizationId: string;
    campaignId: string;
    runId: string;
  }): Promise<DiscoverySettlementResult | null> {
    const reservation = await this.repository.findActiveReservationForRun(
      params.organizationId,
      params.campaignId,
      params.runId
    );
    if (!reservation) {
      return null;
    }

    const usage = await this.repository.getUsageCountsForRun(
      this.repository.prisma,
      params.organizationId,
      params.runId
    );
    const actualCredits = usage.mapsCount * CREDIT_RATES.MAPS_RECORD;

    if (actualCredits === 0) {
      const released = await this.release({
        organizationId: params.organizationId,
        reservationId: reservation.id,
        reason: `Discovery run ${params.runId} saved 0 leads; releasing ${reservation.estimated} reserved credits`,
      });
      return {
        reservation: released,
        actualCredits: 0,
        mapsCount: 0,
        refundedCredits: reservation.estimated,
      };
    }

    const committed = await this.commit({
      organizationId: params.organizationId,
      reservationId: reservation.id,
      actualCredits,
      reason: `Discovery settlement for campaign ${params.campaignId} run ${params.runId} (${usage.mapsCount} leads)`,
    });

    return {
      reservation: committed,
      actualCredits,
      mapsCount: usage.mapsCount,
      refundedCredits: Math.max(0, reservation.estimated - actualCredits),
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
   * Settles a single lead's Stage 2 brief reservation item (5 credits).
   * Idempotent: safe on worker retries. Returns null for legacy batches without items.
   */
  async settleStage2Item(
    input: Stage2ItemSettlementInput
  ): Promise<Stage2ItemSettlementResult | null> {
    return this.resolveStage2Item("CAPTURED", {
      ...input,
      reason: `Stage 2 brief generated for lead ${input.leadId} (batch ${input.batchId})`,
    });
  }

  /**
   * Releases a single lead's Stage 2 brief reservation item back to available balance.
   * Idempotent: safe on worker retries. Returns null for legacy batches without items.
   */
  async releaseStage2Item(
    input: Stage2ItemReleaseInput
  ): Promise<Stage2ItemSettlementResult | null> {
    return this.resolveStage2Item("RELEASED", {
      ...input,
      reason:
        input.reason ??
        `Stage 2 brief failed/cancelled for lead ${input.leadId} (batch ${input.batchId})`,
    });
  }

  /**
   * Atomically captures or releases a single Stage 2 CreditReservationItem
   * using wallet-first locking order and auto-finalizes the parent reservation
   * once no PENDING items remain.
   */
  private async resolveStage2Item(
    mode: "CAPTURED" | "RELEASED",
    params: {
      organizationId: string;
      campaignId: string;
      batchId: string;
      leadId: string;
      jobId?: string;
      kind?: JobKind;
      reason: string;
    }
  ): Promise<Stage2ItemSettlementResult | null> {
    return this.repository.prisma.$transaction(
      async (tx) => {
        const account = await this.repository.getAccountForUpdate(tx, params.organizationId);
        if (!account) throw new NotFoundError("Credit account not found.");

        const reservation = await this.repository.findLatestReservationForBatch(
          params.organizationId,
          params.campaignId,
          params.batchId,
          tx
        );
        if (!reservation) {
          return null;
        }

        const item = await this.repository.findReservationItem(
          tx,
          reservation.id,
          params.leadId,
          params.kind ?? "INTERPRET"
        );
        if (!item) {
          return null;
        }

        // Idempotent return if this lead's item was already settled or released
        if (item.status !== "PENDING") {
          return {
            item,
            reservation,
            settledCredits: item.status === "CAPTURED" ? item.credits : 0,
            releasedCredits: item.status === "RELEASED" ? item.credits : 0,
            parentFinalized: reservation.status !== "OPEN",
          };
        }

        if (reservation.status !== "OPEN") {
          throw new ConflictError(
            `Cannot resolve item ${item.id} because parent reservation ${reservation.id} is ${reservation.status}.`
          );
        }

        const newReserved = account.reserved - item.credits;
        if (newReserved < 0) {
          logger.error(
            {
              organizationId: params.organizationId,
              reserved: account.reserved,
              itemCredits: item.credits,
              leadId: params.leadId,
            },
            "Invariant violation: reserved would go negative on Stage 2 item resolution"
          );
        }

        const isCapture = mode === "CAPTURED";
        const newBalance = isCapture ? account.balance : account.balance + item.credits;

        await this.repository.updateAccount(tx, params.organizationId, {
          balance: newBalance,
          reserved: Math.max(newReserved, 0),
        });

        const updatedItem = await this.repository.updateReservationItem(tx, item.id, {
          status: mode,
          settledAt: new Date(),
          jobId: params.jobId ?? item.jobId,
        });

        const newCaptured = isCapture ? reservation.captured + item.credits : reservation.captured;
        const remainingPending = await this.repository.countPendingReservationItems(tx, reservation.id);
        const parentFinalized = remainingPending === 0;
        const parentStatus = parentFinalized
          ? newCaptured > 0
            ? "CAPTURED"
            : "RELEASED"
          : "OPEN";

        const updatedReservation = await this.repository.updateReservation(tx, reservation.id, {
          captured: newCaptured,
          status: parentStatus,
        });

        await this.repository.appendLedger(tx, {
          organizationId: params.organizationId,
          kind: isCapture ? "COMMIT" : "RELEASE",
          amount: isCapture ? -item.credits : 0,
          balanceAfter: newBalance,
          reason: params.reason,
          reservationId: reservation.id,
        });

        return {
          item: updatedItem,
          reservation: updatedReservation,
          settledCredits: isCapture ? item.credits : 0,
          releasedCredits: isCapture ? 0 : item.credits,
          parentFinalized,
        };
      },
      { maxWait: 15000, timeout: 15000 }
    );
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

      // Check batch jobs if batchId is present (only skip if jobs are genuinely active/recent)
      if (res.batchId) {
        const activeBatchJobs = await this.repository.prisma.job.findMany({
          where: {
            batchId: res.batchId,
            OR: [
              { status: "PROCESSING", updatedAt: { gte: new Date(Date.now() - 10 * 60 * 1000) } },
              { status: "PENDING", dispatchLockedAt: { gte: activeLeaseCutoff } },
              { status: "PENDING", nextDispatchAt: { gt: now } },
              { status: "PENDING", dispatchedAt: null },
            ],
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
        const itemCount = await this.repository.countReservationItems(this.repository.prisma, res.id);
        if (itemCount > 0 && res.campaignId && res.batchId) {
          const pendingItems = await this.repository.findPendingReservationItems(
            this.repository.prisma,
            res.id
          );
          for (const pending of pendingItems) {
            await this.releaseStage2Item({
              organizationId: res.organizationId,
              campaignId: res.campaignId,
              batchId: res.batchId,
              leadId: pending.leadId,
              jobId: pending.jobId ?? undefined,
              kind: pending.kind,
              reason: `Stale reservation item recovered (> ${olderThanHours}h / expired)`,
            });
          }
        } else if (res.runId && res.campaignId) {
          // Settle any saved Discovery MAPS_RECORD usage and refund the unused remainder
          await this.settleDiscovery({
            organizationId: res.organizationId,
            campaignId: res.campaignId,
            runId: res.runId,
          });
        } else {
          await this.release({
            organizationId: res.organizationId,
            reservationId: res.id,
            reason: `Stale reservation recovered (> ${olderThanHours}h / expired)`,
          });
        }
        recoveredCount++;
        logger.info(
          { reservationId: res.id, organizationId: res.organizationId },
          "Stale sweeper: recovered abandoned reservation."
        );
      } catch (err) {
        // ConflictError means the reservation was settled concurrently — safe to ignore
        if (err instanceof ConflictError) {
          logger.info(
            { reservationId: res.id },
            "Stale sweeper: reservation settled concurrently; skipping."
          );
        } else {
          logger.error({ err, reservationId: res.id }, "Failed to recover stale reservation");
        }
      }
    }

    return { recoveredCount };
  }
}
