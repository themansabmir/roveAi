import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { CreditRepository } from "./credit.repository";
import { CreditService } from "./credit.service";
import {
  CREDIT_RATES,
  validateNonNegativeInteger,
  validatePositiveInteger,
} from "./credit.types";
import {
  BadRequestError,
  ConflictError,
  InternalServerError,
  PaymentRequiredError,
} from "@core/errors";

const hasRealDb = Boolean(
  process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("HOST-pooler.REGION.aws.neon.tech")
);

describe("Credit Validation (Unit Tests)", () => {
  it("accepts positive integers for reservations and grants", () => {
    expect(() => validatePositiveInteger(1, "credits")).not.toThrow();
    expect(() => validatePositiveInteger(100, "credits")).not.toThrow();
  });

  it("rejects zero, negative, and fractional values for positive integer validations", () => {
    expect(() => validatePositiveInteger(0, "credits")).toThrow(BadRequestError);
    expect(() => validatePositiveInteger(-5, "credits")).toThrow(BadRequestError);
    expect(() => validatePositiveInteger(10.5, "credits")).toThrow(BadRequestError);
    expect(() => validatePositiveInteger(NaN, "credits")).toThrow(BadRequestError);
  });

  it("accepts zero and positive integers for commit validations", () => {
    expect(() => validateNonNegativeInteger(0, "credits")).not.toThrow();
    expect(() => validateNonNegativeInteger(50, "credits")).not.toThrow();
  });

  it("rejects negative and fractional values for non-negative validations", () => {
    expect(() => validateNonNegativeInteger(-1, "credits")).toThrow(BadRequestError);
    expect(() => validateNonNegativeInteger(5.2, "credits")).toThrow(BadRequestError);
  });
});

describe.skipIf(!hasRealDb)("Credit Engine & Invariant (Database Integration Tests)", () => {
  let prisma: PrismaClient;
  let creditRepo: CreditRepository;
  let creditService: CreditService;
  const createdOrgIds: string[] = [];

  beforeAll(async () => {
    const connectionString = process.env.DATABASE_URL!;
    const adapter = new PrismaPg({ connectionString });
    prisma = new PrismaClient({ adapter });
    creditRepo = new CreditRepository(prisma);
    creditService = new CreditService(creditRepo);
  });

  afterAll(async () => {
    if (createdOrgIds.length > 0) {
      await prisma.organization.deleteMany({
        where: { id: { in: createdOrgIds } },
      });
    }
    await prisma.$disconnect();
  });

  /**
   * Helper to create an isolated organization with an initialized wallet
   */
  async function createTestWallet(initialBalance = 50): Promise<string> {
    const rand = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const org = await prisma.organization.create({
      data: {
        name: `Billing Test Org ${rand}`,
        slug: `billing-test-${rand}`,
        creditAccount: {
          create: {
            balance: initialBalance,
            reserved: 0,
            lifetimeGranted: initialBalance,
          },
        },
        creditLedger: {
          create: {
            kind: "GRANT",
            amount: initialBalance,
            balanceAfter: initialBalance,
            reason: "Initial test grant",
          },
        },
      },
    });
    createdOrgIds.push(org.id);
    return org.id;
  }

  /**
   * Asserts the fundamental accounting invariant:
   * SUM(CreditLedger.amount) === CreditAccount.balance + CreditAccount.reserved
   */
  async function assertLedgerInvariant(organizationId: string): Promise<void> {
    const account = await creditRepo.getAccount(organizationId);
    expect(account).not.toBeNull();
    const ledgerSum = await creditRepo.getLedgerSum(organizationId);
    expect(ledgerSum).toBe(account!.balance + account!.reserved);
    expect(account!.balance).toBe(account!.balance);
  }

  it("preserves invariant on initial signup bonus grant", async () => {
    const orgId = await createTestWallet(50);
    const account = await creditRepo.getAccount(orgId);

    expect(account?.balance).toBe(50);
    expect(account?.reserved).toBe(0);
    expect(account?.lifetimeGranted).toBe(50);

    await assertLedgerInvariant(orgId);
  });

  it("handles grant and package purchase correctly, preserving invariant", async () => {
    const orgId = await createTestWallet(50);

    const updated = await creditService.grant({
      organizationId: orgId,
      amount: 1500,
      reason: "Purchased starter pack",
      isPurchase: true,
    });

    expect(updated.balance).toBe(1550);
    expect(updated.lifetimeGranted).toBe(1550);
    expect(updated.reserved).toBe(0);

    await assertLedgerInvariant(orgId);
  });

  it("handles standard reservation and release lifecycle", async () => {
    const orgId = await createTestWallet(100);

    const res = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: `test:res:${Date.now()}:1`,
      estimatedCredits: 40,
    });

    expect(res.status).toBe("OPEN");
    expect(res.estimated).toBe(40);

    let account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(60);
    expect(account?.reserved).toBe(40);
    await assertLedgerInvariant(orgId);

    // Release reservation
    const released = await creditService.release({
      organizationId: orgId,
      reservationId: res.id,
      reason: "Operation cancelled",
    });

    expect(released.status).toBe("RELEASED");

    account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(100);
    expect(account?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);
  });

  it("handles exact commit where actualCredits === estimatedCredits", async () => {
    const orgId = await createTestWallet(100);

    const res = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: `test:res:${Date.now()}:2`,
      estimatedCredits: 60,
    });

    const committed = await creditService.commit({
      organizationId: orgId,
      reservationId: res.id,
      actualCredits: 60,
      reason: "Exact consumption",
    });

    expect(committed.status).toBe("CAPTURED");
    expect(committed.captured).toBe(60);

    const account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(40);
    expect(account?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);
  });

  it("handles under-consumption by refunding unused reservation", async () => {
    const orgId = await createTestWallet(1500);

    const res = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: `test:res:${Date.now()}:3`,
      estimatedCredits: 110,
    });

    let account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(1390);
    expect(account?.reserved).toBe(110);

    // Consume only 46 credits
    const committed = await creditService.commit({
      organizationId: orgId,
      reservationId: res.id,
      actualCredits: 46,
      reason: "Under-consumption completed",
    });

    expect(committed.status).toBe("CAPTURED");
    expect(committed.captured).toBe(46);

    // 110 - 46 = 64 credits refunded to balance
    account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(1454); // 1390 + 64 = 1454
    expect(account?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);
  });

  it("handles zero-usage commit by refunding 100% of reservation", async () => {
    const orgId = await createTestWallet(200);

    const res = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: `test:res:${Date.now()}:4`,
      estimatedCredits: 50,
    });

    const committed = await creditService.commit({
      organizationId: orgId,
      reservationId: res.id,
      actualCredits: 0,
      reason: "Zero usage completed",
    });

    expect(committed.status).toBe("CAPTURED");
    expect(committed.captured).toBe(0);

    const account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(200);
    expect(account?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);
  });

  it("rejects reserve with PaymentRequiredError (402) when balance is insufficient", async () => {
    const orgId = await createTestWallet(20);

    await expect(
      creditService.reserve({
        organizationId: orgId,
        idempotencyKey: `test:insuff:${Date.now()}`,
        estimatedCredits: 50,
      })
    ).rejects.toThrow(PaymentRequiredError);

    try {
      await creditService.reserve({
        organizationId: orgId,
        idempotencyKey: `test:insuff2:${Date.now()}`,
        estimatedCredits: 50,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(PaymentRequiredError);
      const payErr = err as PaymentRequiredError;
      expect(payErr.statusCode).toBe(402);
      expect(payErr.code).toBe("PAYMENT_REQUIRED");
      expect(payErr.details).toEqual({ required: 50, available: 20, shortfall: 30 });
    }
  });

  it("handles overconsumption covered by available balance without NEEDS_RECONCILIATION", async () => {
    const orgId = await createTestWallet(50);

    const res = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: `test:overcov:${Date.now()}`,
      estimatedCredits: 20,
    });

    // Available balance is 30; actual is 35 (overage of 15 <= 30)
    const committed = await creditService.commit({
      organizationId: orgId,
      reservationId: res.id,
      actualCredits: 35,
      reason: "Covered overage",
    });

    expect(committed.status).toBe("CAPTURED");
    expect(committed.captured).toBe(35);
    expect(committed.uncovered).toBe(0);

    const account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(15);
    expect(account?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);
  });

  it("handles uncovered overage: sets NEEDS_RECONCILIATION (balance >= 0), blocks new reserves, and reconciles FIFO on grant", async () => {
    const orgId = await createTestWallet(50);

    // Also create a second reservation that stays OPEN to verify idempotency ordering
    const openKey = `test:open-before-recon:${Date.now()}`;
    const openRes = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: openKey,
      estimatedCredits: 10,
    });

    const res = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: `test:res:${Date.now()}:5`,
      estimatedCredits: 40,
    });

    let account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(0);
    expect(account?.reserved).toBe(50);

    // Actual usage exceeds reservation by 25 credits, and available balance is 0
    const committed = await creditService.commit({
      organizationId: orgId,
      reservationId: res.id,
      actualCredits: 65,
      reason: "Overage incurred",
    });

    expect(committed.status).toBe("NEEDS_RECONCILIATION");
    expect(committed.captured).toBe(40);
    expect(committed.uncovered).toBe(25);

    account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(0); // Never negative!
    expect(account?.reserved).toBe(10); // Only openRes remains reserved
    await assertLedgerInvariant(orgId);

    // Subsequent NEW reservation must be rejected with 402 PaymentRequiredError while NEEDS_RECONCILIATION exists
    await expect(
      creditService.reserve({
        organizationId: orgId,
        idempotencyKey: `test:res:${Date.now()}:blocked`,
        estimatedCredits: 5,
      })
    ).rejects.toThrow(PaymentRequiredError);

    // Idempotent retry of existing OPEN reservation MUST still succeed!
    const retriedOpen = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: openKey,
      estimatedCredits: 10,
    });
    expect(retriedOpen.id).toBe(openRes.id);

    // Partial grant (10 < 25) settles 10 uncovered, leaves 15 uncovered and status NEEDS_RECONCILIATION
    const afterPartial = await creditService.grant({
      organizationId: orgId,
      amount: 10,
      reason: "Partial top-up",
      isPurchase: true,
    });
    expect(afterPartial.balance).toBe(0);
    const partialRes = await creditRepo.findReservationById(res.id);
    expect(partialRes?.status).toBe("NEEDS_RECONCILIATION");
    expect(partialRes?.captured).toBe(50);
    expect(partialRes?.uncovered).toBe(15);
    await assertLedgerInvariant(orgId);

    // Grant 100 credits to clear remaining 15 uncovered + leave 85 available
    const restored = await creditService.grant({
      organizationId: orgId,
      amount: 100,
      reason: "Payment to clear uncovered balance",
      isPurchase: true,
    });

    expect(restored.balance).toBe(85); // 100 - 15 = 85
    const settledRes = await creditRepo.findReservationById(res.id);
    expect(settledRes?.status).toBe("CAPTURED");
    expect(settledRes?.captured).toBe(65);
    expect(settledRes?.uncovered).toBe(0);
    await assertLedgerInvariant(orgId);

    // Verify separate PURCHASE and ADJUST ledger entries exist
    const { items: ledgerItems } = await creditRepo.listLedgerPaginated(orgId, { limit: 20, offset: 0 });
    const adjustEntries = ledgerItems.filter((l) => l.kind === "ADJUST" && l.reservationId === res.id);
    expect(adjustEntries.length).toBe(2);
    expect(adjustEntries.reduce((s, e) => s + e.amount, 0)).toBe(-25);

    // Release the remaining openRes to clean up
    await creditService.release({
      organizationId: orgId,
      reservationId: openRes.id,
      reason: "Cleanup",
    });
    await assertLedgerInvariant(orgId);
  });

  it("enforces cross-tenant guard on commit and release", async () => {
    const orgA = await createTestWallet(100);
    const orgB = await createTestWallet(100);

    const resA = await creditService.reserve({
      organizationId: orgA,
      idempotencyKey: `test:xtenant:${Date.now()}`,
      estimatedCredits: 20,
    });

    await expect(
      creditService.commit({
        organizationId: orgB,
        reservationId: resA.id,
        actualCredits: 10,
        reason: "Cross-tenant attempt",
      })
    ).rejects.toThrow(ConflictError);

    await expect(
      creditService.release({
        organizationId: orgB,
        reservationId: resA.id,
        reason: "Cross-tenant release",
      })
    ).rejects.toThrow(ConflictError);
  });

  it("throws InternalServerError (500) when wallet is missing for an existing org without auto-creating", async () => {
    const rand = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const orgWithoutWallet = await prisma.organization.create({
      data: {
        name: `No Wallet Org ${rand}`,
        slug: `no-wallet-${rand}`,
      },
    });
    createdOrgIds.push(orgWithoutWallet.id);

    await expect(creditService.getBalance(orgWithoutWallet.id)).rejects.toThrow(InternalServerError);
    await expect(
      creditService.reserve({
        organizationId: orgWithoutWallet.id,
        idempotencyKey: `test:missing-wallet:${Date.now()}`,
        estimatedCredits: 10,
      })
    ).rejects.toThrow(InternalServerError);

    const account = await creditRepo.getAccount(orgWithoutWallet.id);
    expect(account).toBeNull();
  });

  it("serializes concurrent reservations safely without negative balance", async () => {
    const orgId = await createTestWallet(50);

    const results = await Promise.allSettled([
      creditService.reserve({
        organizationId: orgId,
        idempotencyKey: `test:conc:1:${Date.now()}`,
        estimatedCredits: 30,
      }),
      creditService.reserve({
        organizationId: orgId,
        idempotencyKey: `test:conc:2:${Date.now()}`,
        estimatedCredits: 30,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(PaymentRequiredError);

    const account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(20);
    expect(account?.reserved).toBe(30);
    await assertLedgerInvariant(orgId);
  });

  it("returns balance, active packs, and paginated ledger via billing read methods", async () => {
    const orgId = await createTestWallet(100);
    await creditService.grant({
      organizationId: orgId,
      amount: 50,
      reason: "Bonus grant",
    });

    const balance = await creditService.getBalance(orgId);
    expect(balance).toEqual({
      balance: 150,
      reserved: 0,
      lifetimeGranted: 150,
    });

    const packs = await creditService.listPacks();
    expect(Array.isArray(packs)).toBe(true);
    for (let i = 1; i < packs.length; i++) {
      expect(packs[i].sortOrder).toBeGreaterThanOrEqual(packs[i - 1].sortOrder);
    }

    const page1 = await creditService.getLedger(orgId, { limit: 1, offset: 0 });
    expect(page1.total).toBe(2);
    expect(page1.items.length).toBe(1);
    expect(page1.limit).toBe(1);
    expect(page1.offset).toBe(0);

    const page2 = await creditService.getLedger(orgId, { limit: 1, offset: 1 });
    expect(page2.items.length).toBe(1);
    expect(page2.items[0].id).not.toBe(page1.items[0].id);
  });

  it("guarantees reservation idempotency across OPEN, CAPTURED, and RELEASED states", async () => {
    const orgId = await createTestWallet(300);
    const key = `test:idemp:${Date.now()}`;

    // 1. Initial reservation
    const first = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: key,
      estimatedCredits: 50,
    });
    expect(first.status).toBe("OPEN");

    let account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(250);

    // 2. Retry while OPEN reuses the reservation without double-debiting
    const retryOpen = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: key,
      estimatedCredits: 50,
    });
    expect(retryOpen.id).toBe(first.id);

    account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(250); // Did not debit again

    // 3. Commit reservation
    await creditService.commit({
      organizationId: orgId,
      reservationId: first.id,
      actualCredits: 40,
      reason: "Completed",
    });

    // 4. Retry while CAPTURED returns the completed reservation
    const retryCaptured = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: key,
      estimatedCredits: 50,
    });
    expect(retryCaptured.id).toBe(first.id);
    expect(retryCaptured.status).toBe("CAPTURED");

    // 5. Released reservation cannot be reused
    const releaseKey = `test:idemp:rel:${Date.now()}`;
    const toRelease = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: releaseKey,
      estimatedCredits: 30,
    });
    await creditService.release({
      organizationId: orgId,
      reservationId: toRelease.id,
      reason: "Cancelled",
    });

    await expect(
      creditService.reserve({
        organizationId: orgId,
        idempotencyKey: releaseKey,
        estimatedCredits: 30,
      })
    ).rejects.toThrow(ConflictError);
  });

  it("settles Stage 1 correctly with exact rates and excludes other runs", async () => {
    const orgId = await createTestWallet(500);
    const runId1 = `run_test_${Date.now()}_1`;
    const runId2 = `run_test_${Date.now()}_2`;

    // Campaign setup
    const campaign = await prisma.campaign.create({
      data: {
        organizationId: orgId,
        niche: "Roofing",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 10,
        status: "PROCESSING",
      },
    });

    // Reserve for run 1
    await creditService.reserve({
      organizationId: orgId,
      campaignId: campaign.id,
      runId: runId1,
      idempotencyKey: `res:s1:${orgId}:${campaign.id}:run:${runId1}`,
      estimatedCredits: 110, // 10 leads * 11
    });

    // Record usage events for run 1: 5 maps (5 credits), 12 pages (12 credits), 3 PSI runs (6 credits) = 23 credits
    await prisma.usageEvent.createMany({
      data: [
        { organizationId: orgId, campaignId: campaign.id, runId: runId1, kind: "MAPS_RECORD", quantity: 5 },
        { organizationId: orgId, campaignId: campaign.id, runId: runId1, kind: "WEBSITE_PAGE", quantity: 12 },
        { organizationId: orgId, campaignId: campaign.id, runId: runId1, kind: "LIGHTHOUSE_RUN", quantity: 3 },
        // Unrelated token event (must be excluded from billable usage)
        { organizationId: orgId, campaignId: campaign.id, runId: runId1, kind: "LLM_INPUT_TOKEN", quantity: 4500 },
        // Another run's usage (must NOT be counted toward run 1)
        { organizationId: orgId, campaignId: campaign.id, runId: runId2, kind: "MAPS_RECORD", quantity: 20 },
      ],
    });

    const settlement = await creditService.settleStage1({
      organizationId: orgId,
      campaignId: campaign.id,
      runId: runId1,
    });

    expect(settlement).not.toBeNull();
    expect(settlement?.actualCredits).toBe(23); // (5*1) + (12*1) + (3*2) = 23
    expect(settlement?.refundedCredits).toBe(87); // 110 - 23 = 87
    expect(settlement?.reservation.status).toBe("CAPTURED");

    await assertLedgerInvariant(orgId);
  });

  it("settles Stage 2 correctly at 5 credits per successful brief and refunds remainder", async () => {
    const orgId = await createTestWallet(500);
    const batchId = `batch_${Date.now()}`;

    const campaign = await prisma.campaign.create({
      data: {
        organizationId: orgId,
        niche: "Plumbing",
        serviceType: "SEO",
        city: "Dallas",
        region: "TX",
        country: "US",
        maxLeads: 5,
      },
    });

    // Create 3 leads
    const leads = await Promise.all([
      prisma.campaignLead.create({
        data: {
          campaign: { connect: { id: campaign.id } },
          business: {
            create: {
              organizationId: orgId,
              provider: "apify",
              providerId: `prov_${Date.now()}_1`,
              name: "Biz 1",
              normalizedName: "biz 1",
              websiteClass: "OWNED_SITE",
            },
          },
          auditStatus: "COMPLETED",
          aiStatus: "COMPLETED",
        },
      }),
      prisma.campaignLead.create({
        data: {
          campaign: { connect: { id: campaign.id } },
          business: {
            create: {
              organizationId: orgId,
              provider: "apify",
              providerId: `prov_${Date.now()}_2`,
              name: "Biz 2",
              normalizedName: "biz 2",
              websiteClass: "OWNED_SITE",
            },
          },
          auditStatus: "COMPLETED",
          aiStatus: "COMPLETED",
        },
      }),
      prisma.campaignLead.create({
        data: {
          campaign: { connect: { id: campaign.id } },
          business: {
            create: {
              organizationId: orgId,
              provider: "apify",
              providerId: `prov_${Date.now()}_3`,
              name: "Biz 3",
              normalizedName: "biz 3",
              websiteClass: "OWNED_SITE",
            },
          },
          auditStatus: "COMPLETED",
          aiStatus: "SKIPPED_GATE",
        },
      }),
    ]);

    // Reserve for 3 briefs: 3 * 5 = 15 credits
    await creditService.reserve({
      organizationId: orgId,
      campaignId: campaign.id,
      batchId,
      idempotencyKey: `res:s2:${orgId}:${campaign.id}:batch:${batchId}`,
      estimatedCredits: 15,
    });

    // Lead 1 & Lead 2 succeed, Lead 3 fails
    await prisma.job.createMany({
      data: [
        { organizationId: orgId, campaignId: campaign.id, leadId: leads[0].id, batchId, kind: "INTERPRET", status: "COMPLETED" },
        { organizationId: orgId, campaignId: campaign.id, leadId: leads[1].id, batchId, kind: "INTERPRET", status: "COMPLETED" },
        { organizationId: orgId, campaignId: campaign.id, leadId: leads[2].id, batchId, kind: "INTERPRET", status: "FAILED" },
      ],
    });

    // Create Brief records for Lead 1 & Lead 2
    await prisma.brief.createMany({
      data: [
        { organizationId: orgId, leadId: leads[0].id, aiStatus: "COMPLETED", content: {} },
        { organizationId: orgId, leadId: leads[1].id, aiStatus: "COMPLETED", content: {} },
      ],
    });

    const result = await creditService.settleStage2({
      organizationId: orgId,
      campaignId: campaign.id,
      batchId,
    });

    expect(result).not.toBeNull();
    expect(result?.successfulBriefs).toBe(2);
    expect(result?.actualCredits).toBe(10); // 2 * 5 = 10
    expect(result?.refundedCredits).toBe(5); // 15 - 10 = 5

    await assertLedgerInvariant(orgId);
  });

  it("stale reservation recovery releases abandoned reservations while protecting active jobs", async () => {
    const orgId = await createTestWallet(500);

    // 1. Truly abandoned reservation (>25 hours old, no jobs)
    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const abandoned = await prisma.creditReservation.create({
      data: {
        organizationId: orgId,
        idempotencyKey: `stale:abandoned:${Date.now()}`,
        estimated: 40,
        status: "OPEN",
        createdAt: twentyFiveHoursAgo,
      },
    });
    // Adjust reserved on account to reflect the reservation
    await prisma.creditAccount.update({
      where: { organizationId: orgId },
      data: { balance: 460, reserved: 40 },
    });

    // 2. Stale reservation (>25 hours old), BUT has an actively executing job
    const runWithActiveJob = `run_active_${Date.now()}`;
    const activeRes = await prisma.creditReservation.create({
      data: {
        organizationId: orgId,
        runId: runWithActiveJob,
        idempotencyKey: `stale:active:${Date.now()}`,
        estimated: 30,
        status: "OPEN",
        createdAt: twentyFiveHoursAgo,
      },
    });
    const campaign = await prisma.campaign.create({
      data: {
        organizationId: orgId,
        niche: "Dentists",
        serviceType: "SEO",
        city: "Denver",
        region: "CO",
        country: "US",
        maxLeads: 5,
        status: "PROCESSING",
      },
    });
    await prisma.job.create({
      data: {
        organizationId: orgId,
        campaignId: campaign.id,
        id: runWithActiveJob,
        kind: "DISCOVER",
        status: "PROCESSING",
        updatedAt: new Date(), // updated recently!
      },
    });
    await prisma.creditAccount.update({
      where: { organizationId: orgId },
      data: { balance: 430, reserved: 70 },
    });

    // Run sweeper
    const sweep = await creditService.recoverStaleReservations(24);
    expect(sweep.recoveredCount).toBeGreaterThanOrEqual(1);

    // Abandoned reservation was released
    const checkAbandoned = await creditRepo.findReservationById(abandoned.id);
    expect(checkAbandoned?.status).toBe("RELEASED");

    // Active reservation was protected and remained OPEN
    const checkActive = await creditRepo.findReservationById(activeRes.id);
    expect(checkActive?.status).toBe("OPEN");

    await assertLedgerInvariant(orgId);
  });

  // ---------------------------------------------------------------------------
  // Phase B — Pre-flight Estimation & Atomic Reservation + Job Creation
  // ---------------------------------------------------------------------------

  it("estimateStage1 and estimateStage2 compute accurate costs and sufficiency", async () => {
    const orgId = await createTestWallet(50);

    const s1Low = await creditService.estimateStage1(orgId, { maxLeads: 3 });
    expect(s1Low.estimation.totalCredits).toBe(33); // 3 * (1 + 8 + 2)
    expect(s1Low.preflight.sufficient).toBe(true);
    expect(s1Low.preflight.shortfall).toBe(0);
    expect(s1Low.quota.sufficient).toBe(true);
    expect(s1Low.quota.requested).toBe(3);

    const s1High = await creditService.estimateStage1(orgId, { maxLeads: 10 });
    expect(s1High.estimation.totalCredits).toBe(110);
    expect(s1High.preflight.sufficient).toBe(false);
    expect(s1High.preflight.shortfall).toBe(60);

    // Setup campaign with 2 eligible leads and 1 already COMPLETED lead
    const campaign = await prisma.campaign.create({
      data: {
        organizationId: orgId,
        niche: "Plumbing",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 5,
      },
    });
    const biz1 = await prisma.business.create({
      data: {
        organizationId: orgId,
        name: "Biz 1",
        normalizedName: "biz 1",
        city: "Austin",
        region: "TX",
        country: "US",
        provider: "apify",
        providerId: `pid_${Date.now()}_1`,
        websiteClass: "OWNED_SITE",
      },
    });
    const biz2 = await prisma.business.create({
      data: {
        organizationId: orgId,
        name: "Biz 2",
        normalizedName: "biz 2",
        city: "Austin",
        region: "TX",
        country: "US",
        provider: "apify",
        providerId: `pid_${Date.now()}_2`,
        websiteClass: "OWNED_SITE",
      },
    });
    const lead1 = await prisma.campaignLead.create({
      data: { campaignId: campaign.id, businessId: biz1.id, auditStatus: "COMPLETED", aiStatus: "SKIPPED_GATE" },
    });
    const lead2 = await prisma.campaignLead.create({
      data: { campaignId: campaign.id, businessId: biz2.id, auditStatus: "COMPLETED", aiStatus: "COMPLETED" },
    });

    const s2Default = await creditService.estimateStage2(orgId, {
      campaignId: campaign.id,
      leadIds: [lead1.id, lead2.id],
    });
    expect(s2Default.estimation.eligibleLeadCount).toBe(1);
    expect(s2Default.estimation.totalCredits).toBe(5);
    expect(s2Default.preflight.sufficient).toBe(true);

    const s2Forced = await creditService.estimateStage2(orgId, {
      campaignId: campaign.id,
      leadIds: [lead1.id, lead2.id],
      force: true,
    });
    expect(s2Forced.estimation.eligibleLeadCount).toBe(2);
    expect(s2Forced.estimation.totalCredits).toBe(10);
  });

  it(
    "CampaignService.run() rolls back job creation on 402 PaymentRequiredError and handles concurrent runs safely",
    async () => {
    const { CampaignRepository } = await import("@features/campaigns/campaign.repository");
    const { CampaignService } = await import("@features/campaigns/campaign.service");
    const mockQueue = { enqueue: async () => "q_1", publish: async () => "q_1", stop: async () => {} } as any;
    const campaignRepo = new CampaignRepository(prisma);
    const campaignService = new CampaignService(campaignRepo, mockQueue, creditService);

    // 1. Insufficient balance -> 402 rollback (0 jobs created, status reverted to DRAFT)
    const orgPoor = await createTestWallet(3);
    const poorCampaign = await prisma.campaign.create({
      data: {
        organizationId: orgPoor,
        niche: "HVAC",
        serviceType: "SEO",
        city: "Miami",
        region: "FL",
        country: "US",
        maxLeads: 5, // needs 5 discovery credits
        status: "DRAFT",
      },
    });

    await expect(campaignService.run(orgPoor, poorCampaign.id)).rejects.toThrow(PaymentRequiredError);

    const orphanJobs = await prisma.job.findMany({ where: { campaignId: poorCampaign.id } });
    expect(orphanJobs.length).toBe(0);
    const poorCampaignAfter = await prisma.campaign.findUnique({ where: { id: poorCampaign.id } });
    expect(poorCampaignAfter?.status).toBe("DRAFT");
    const poorAccount = await creditRepo.getAccount(orgPoor);
    expect(poorAccount?.balance).toBe(3);
    expect(poorAccount?.reserved).toBe(0);

    // 2. Maps monthly quota exceeded -> throws QuotaExceededError
    const orgQuota = await createTestWallet(500);
    // Lower mapsRecordLimit to 5
    await prisma.organization.update({
      where: { id: orgQuota },
      data: { mapsRecordLimit: 5 },
    });
    const quotaCampaign = await prisma.campaign.create({
      data: {
        organizationId: orgQuota,
        niche: "Roofing",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 10, // 10 > 5 limit
        status: "DRAFT",
      },
    });
    const { QuotaExceededError } = await import("@core/errors");
    await expect(campaignService.run(orgQuota, quotaCampaign.id)).rejects.toThrow(QuotaExceededError);

    const quotaEstimate = await creditService.estimateStage1(orgQuota, { maxLeads: 10 });
    expect(quotaEstimate.quota.sufficient).toBe(false);
    expect(quotaEstimate.quota.limit).toBe(5);
    expect(quotaEstimate.quota.requested).toBe(10);

    // 3. Concurrent campaign runs -> only 1 job and 1 reservation created
    const orgRich = await createTestWallet(200);
    const richCampaign = await prisma.campaign.create({
      data: {
        organizationId: orgRich,
        niche: "Roofing",
        serviceType: "SEO",
        city: "Dallas",
        region: "TX",
        country: "US",
        maxLeads: 5, // needs 5 discovery credits
        status: "DRAFT",
      },
    });

    await Promise.all([
      campaignService.run(orgRich, richCampaign.id),
      campaignService.run(orgRich, richCampaign.id),
    ]);

    const richJobs = await prisma.job.findMany({ where: { campaignId: richCampaign.id } });
    expect(richJobs.length).toBe(1);
    const richAccount = await creditRepo.getAccount(orgRich);
    expect(richAccount?.balance).toBe(195); // 200 - 5, not 200 - 10
    expect(richAccount?.reserved).toBe(5);
    await assertLedgerInvariant(orgRich);

    // 4. Discovery settlement commits actual MAPS_RECORD count and refunds unused
    const runJob = richJobs[0]!;
    await prisma.usageEvent.create({
      data: {
        organizationId: orgRich,
        campaignId: richCampaign.id,
        runId: runJob.id,
        kind: "MAPS_RECORD",
        quantity: 3,
      },
    });
    const settled = await creditService.settleDiscovery({
      organizationId: orgRich,
      campaignId: richCampaign.id,
      runId: runJob.id,
    });
    expect(settled?.actualCredits).toBe(3);
    expect(settled?.refundedCredits).toBe(2);
    expect(settled?.reservation.status).toBe("CAPTURED");
    const settledAccount = await creditRepo.getAccount(orgRich);
    expect(settledAccount?.balance).toBe(197);
    expect(settledAccount?.reserved).toBe(0);
    await assertLedgerInvariant(orgRich);
  }, 60000);

  it("LeadService.generateBriefs() rolls back on 402 and serializes concurrent overlapping requests", async () => {
    const { CampaignRepository } = await import("@features/campaigns/campaign.repository");
    const { LeadService } = await import("@features/campaigns/lead.service");
    const { JobDispatcher } = await import("@features/jobs/job-dispatcher");
    const mockQueue = { enqueue: async () => "q_1", publish: async () => "q_1", stop: async () => {} } as any;
    const campaignRepo = new CampaignRepository(prisma);
    const leadService = new LeadService(campaignRepo, creditService);
    const dispatcher = new JobDispatcher(prisma, mockQueue);

    // 1. Insufficient balance -> 402 rollback (0 INTERPRET jobs, aiStatus unchanged)
    const orgPoor = await createTestWallet(4); // needs 5 for 1 brief
    const campPoor = await prisma.campaign.create({
      data: {
        organizationId: orgPoor,
        niche: "Dental",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 5,
      },
    });
    const bizPoor = await prisma.business.create({
      data: {
        organizationId: orgPoor,
        name: "Poor Biz",
        normalizedName: "poor biz",
        city: "Austin",
        region: "TX",
        country: "US",
        provider: "apify",
        providerId: `pid_poor_${Date.now()}`,
        websiteClass: "OWNED_SITE",
      },
    });
    const leadPoor = await prisma.campaignLead.create({
      data: { campaignId: campPoor.id, businessId: bizPoor.id, auditStatus: "COMPLETED", aiStatus: "SKIPPED_GATE" },
    });

    await expect(
      leadService.generateBriefs(orgPoor, campPoor.id, [leadPoor.id], dispatcher)
    ).rejects.toThrow(PaymentRequiredError);

    const poorJobs = await prisma.job.findMany({ where: { campaignId: campPoor.id, kind: "INTERPRET" } });
    expect(poorJobs.length).toBe(0);
    const leadPoorAfter = await prisma.campaignLead.findUnique({ where: { id: leadPoor.id } });
    expect(leadPoorAfter?.aiStatus).toBe("SKIPPED_GATE");

    // 2. Concurrent overlapping requests -> serialized by wallet lock, no double reservation
    const orgRich = await createTestWallet(50);
    const campRich = await prisma.campaign.create({
      data: {
        organizationId: orgRich,
        niche: "Dental",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 5,
      },
    });
    const bizRich = await prisma.business.create({
      data: {
        organizationId: orgRich,
        name: "Rich Biz",
        normalizedName: "rich biz",
        city: "Austin",
        region: "TX",
        country: "US",
        provider: "apify",
        providerId: `pid_rich_${Date.now()}`,
        websiteClass: "OWNED_SITE",
      },
    });
    const leadRich = await prisma.campaignLead.create({
      data: { campaignId: campRich.id, businessId: bizRich.id, auditStatus: "COMPLETED", aiStatus: "SKIPPED_GATE" },
    });

    const [res1, res2] = await Promise.all([
      leadService.generateBriefs(orgRich, campRich.id, [leadRich.id], dispatcher),
      leadService.generateBriefs(orgRich, campRich.id, [leadRich.id], dispatcher),
    ]);

    expect(res1.batchId).toBe(res2.batchId);
    const richJobs = await prisma.job.findMany({ where: { campaignId: campRich.id, kind: "INTERPRET" } });
    expect(richJobs.length).toBe(1);
    const richAccount = await creditRepo.getAccount(orgRich);
    expect(richAccount?.balance).toBe(45); // 50 - 5, not 50 - 10
    expect(richAccount?.reserved).toBe(5);
    await assertLedgerInvariant(orgRich);
  });

  it("Phase D: LeadService creates CreditReservationItem rows and settles/releases per lead incrementally", async () => {
    const { CampaignRepository } = await import("@features/campaigns/campaign.repository");
    const { LeadService } = await import("@features/campaigns/lead.service");
    const { JobDispatcher } = await import("@features/jobs/job-dispatcher");
    const mockQueue = { enqueue: async () => "q_1", publish: async () => "q_1", stop: async () => {} } as any;
    const campaignRepo = new CampaignRepository(prisma);
    const leadService = new LeadService(campaignRepo, creditService);
    const dispatcher = new JobDispatcher(prisma, mockQueue);

    const orgId = await createTestWallet(100);
    const camp = await prisma.campaign.create({
      data: {
        organizationId: orgId,
        niche: "Plumbing",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 10,
      },
    });

    const ts = Date.now();
    await prisma.business.createMany({
      data: Array.from({ length: 4 }, (_, i) => ({
        organizationId: orgId,
        name: `Plumber ${i}`,
        normalizedName: `plumber ${i}`,
        city: "Austin",
        region: "TX",
        country: "US",
        provider: "apify",
        providerId: `pid_d_${i}_${ts}_${Math.random()}`,
        websiteClass: "OWNED_SITE",
      })),
    });
    const businesses = await prisma.business.findMany({
      where: { organizationId: orgId },
      orderBy: { name: "asc" },
    });
    await prisma.campaignLead.createMany({
      data: businesses.map((biz) => ({
        campaignId: camp.id,
        businessId: biz.id,
        auditStatus: "COMPLETED",
        aiStatus: "SKIPPED_GATE",
      })),
    });
    const leadRows = await prisma.campaignLead.findMany({ where: { campaignId: camp.id } });
    const leadIds = leadRows.map((l) => l.id);

    // 1. Reserve 4 leads (20 credits)
    const dispatchRes = await leadService.generateBriefs(orgId, camp.id, leadIds, dispatcher);
    expect(dispatchRes.dispatched).toBe(4);

    let acc = await creditRepo.getAccount(orgId);
    expect(acc?.balance).toBe(80);
    expect(acc?.reserved).toBe(20);

    const reservation = await creditRepo.findActiveReservationForBatch(orgId, camp.id, dispatchRes.batchId);
    expect(reservation).not.toBeNull();
    const itemCount = await creditRepo.countReservationItems(prisma, reservation!.id);
    expect(itemCount).toBe(4);

    // 2. Settle 2 leads incrementally
    for (let i = 0; i < 2; i++) {
      const res = await creditService.settleStage2Item({
        organizationId: orgId,
        campaignId: camp.id,
        batchId: dispatchRes.batchId,
        leadId: leadIds[i]!,
      });
      expect(res).not.toBeNull();
      expect(res!.item.status).toBe("CAPTURED");
      expect(res!.settledCredits).toBe(5);
      expect(res!.parentFinalized).toBe(false);
    }

    acc = await creditRepo.getAccount(orgId);
    expect(acc?.balance).toBe(80); // still 80 while 2 remain pending
    expect(acc?.reserved).toBe(10); // only 2 * 5 = 10 still reserved

    // 3. Release 1 failed lead immediately -> balance jumps to 85 before last lead finishes
    const rel1 = await creditService.releaseStage2Item({
      organizationId: orgId,
      campaignId: camp.id,
      batchId: dispatchRes.batchId,
      leadId: leadIds[2]!,
      reason: "Lead 2 failed",
    });
    expect(rel1!.item.status).toBe("RELEASED");
    expect(rel1!.releasedCredits).toBe(5);
    expect(rel1!.parentFinalized).toBe(false);

    acc = await creditRepo.getAccount(orgId);
    expect(acc?.balance).toBe(85);
    expect(acc?.reserved).toBe(5);

    // 4. Release 4th lead -> parent finalizes as CAPTURED (10 captured, 10 released)
    const rel2 = await creditService.releaseStage2Item({
      organizationId: orgId,
      campaignId: camp.id,
      batchId: dispatchRes.batchId,
      leadId: leadIds[3]!,
      reason: "Lead 3 failed",
    });
    expect(rel2!.parentFinalized).toBe(true);
    expect(rel2!.reservation.status).toBe("CAPTURED");
    expect(rel2!.reservation.captured).toBe(10);

    acc = await creditRepo.getAccount(orgId);
    expect(acc?.balance).toBe(90); // 100 - 10
    expect(acc?.reserved).toBe(0);

    // 5. Idempotent retry on settled & released items -> no wallet or ledger drift
    const retrySettle = await creditService.settleStage2Item({
      organizationId: orgId,
      campaignId: camp.id,
      batchId: dispatchRes.batchId,
      leadId: leadIds[0]!,
    });
    expect(retrySettle!.item.status).toBe("CAPTURED");
    const retryRelease = await creditService.releaseStage2Item({
      organizationId: orgId,
      campaignId: camp.id,
      batchId: dispatchRes.batchId,
      leadId: leadIds[3]!,
    });
    expect(retryRelease!.item.status).toBe("RELEASED");

    acc = await creditRepo.getAccount(orgId);
    expect(acc?.balance).toBe(90);
    expect(acc?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);
  }, 60_000);

  it("Phase D: handles concurrent worker settlements and all-failed batch release", async () => {
    const { CampaignRepository } = await import("@features/campaigns/campaign.repository");
    const { LeadService } = await import("@features/campaigns/lead.service");
    const { JobDispatcher } = await import("@features/jobs/job-dispatcher");
    const mockQueue = { enqueue: async () => "q_1", publish: async () => "q_1", stop: async () => {} } as any;
    const campaignRepo = new CampaignRepository(prisma);
    const leadService = new LeadService(campaignRepo, creditService);
    const dispatcher = new JobDispatcher(prisma, mockQueue);

    const orgId = await createTestWallet(50);
    const camp = await prisma.campaign.create({
      data: {
        organizationId: orgId,
        niche: "Roofing",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 5,
      },
    });

    const ts = Date.now();
    await prisma.business.createMany({
      data: Array.from({ length: 4 }, (_, i) => ({
        organizationId: orgId,
        name: `Roofer ${i}`,
        normalizedName: `roofer ${i}`,
        city: "Austin",
        region: "TX",
        country: "US",
        provider: "apify",
        providerId: `pid_c_${i}_${ts}_${Math.random()}`,
        websiteClass: "OWNED_SITE",
      })),
    });
    const businesses = await prisma.business.findMany({
      where: { organizationId: orgId },
      orderBy: { name: "asc" },
    });
    await prisma.campaignLead.createMany({
      data: businesses.map((biz) => ({
        campaignId: camp.id,
        businessId: biz.id,
        auditStatus: "COMPLETED",
        aiStatus: "SKIPPED_GATE",
      })),
    });
    const leads = (await prisma.campaignLead.findMany({ where: { campaignId: camp.id } })).map((l) => l.id);

    // Batch 1: 4 leads run concurrently (2 succeed, 2 fail)
    const batch1 = await leadService.generateBriefs(orgId, camp.id, leads, dispatcher);
    await Promise.all([
      creditService.settleStage2Item({ organizationId: orgId, campaignId: camp.id, batchId: batch1.batchId, leadId: leads[0]! }),
      creditService.settleStage2Item({ organizationId: orgId, campaignId: camp.id, batchId: batch1.batchId, leadId: leads[1]! }),
      creditService.releaseStage2Item({ organizationId: orgId, campaignId: camp.id, batchId: batch1.batchId, leadId: leads[2]! }),
      creditService.releaseStage2Item({ organizationId: orgId, campaignId: camp.id, batchId: batch1.batchId, leadId: leads[3]! }),
    ]);

    const accAfterBatch1 = await creditRepo.getAccount(orgId);
    expect(accAfterBatch1?.balance).toBe(40); // 50 - 10
    expect(accAfterBatch1?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);

    // Batch 2: single lead fails in a new batch -> parent finalizes as RELEASED
    const batch2Id = `batch2_${Date.now()}`;
    const batch2 = await leadService.generateBriefs(orgId, camp.id, [leads[3]!], dispatcher, batch2Id);
    const allFailRes = await creditService.releaseStage2Item({
      organizationId: orgId,
      campaignId: camp.id,
      batchId: batch2.batchId,
      leadId: leads[3]!,
    });
    expect(allFailRes!.parentFinalized).toBe(true);
    expect(allFailRes!.reservation.status).toBe("RELEASED");
    expect(allFailRes!.reservation.captured).toBe(0);

    const accFinal = await creditRepo.getAccount(orgId);
    expect(accFinal?.balance).toBe(40);
    expect(accFinal?.reserved).toBe(0);
    await assertLedgerInvariant(orgId);
  }, 60_000);

  it("recovers expired itemized audit reservation (expiresAt < now) without double-refunding completed tools", async () => {
    const orgId = await createTestWallet(100);
    const camp = await prisma.campaign.create({
      data: {
        organizationId: orgId,
        niche: "Dental",
        serviceType: "SEO",
        city: "Austin",
        region: "TX",
        country: "US",
        maxLeads: 5,
      },
    });
    const biz = await prisma.business.create({
      data: {
        organizationId: orgId,
        provider: "google_places",
        providerId: `place_exp_${Date.now()}`,
        name: "Smile Clinic",
        normalizedName: "smile clinic",
        websiteUrl: "https://smile.example.com",
        websiteClass: "OWNED_SITE",
      },
    });
    const lead = await prisma.campaignLead.create({
      data: {
        campaignId: camp.id,
        businessId: biz.id,
        auditStatus: "PENDING",
      },
    });

    const batchId = `batch_exp_${Date.now()}`;
    const reservation = await creditService.reserve({
      organizationId: orgId,
      campaignId: camp.id,
      batchId,
      idempotencyKey: `res:exp:${batchId}`,
      estimatedCredits: 3, // 1 CRAWL + 2 AUDIT
      expiresAt: new Date(Date.now() - 60_000), // already expired
    });

    await prisma.$transaction(async (tx) => {
      await creditRepo.createReservationItems(tx, [
        { reservationId: reservation.id, leadId: lead.id, kind: "CRAWL", credits: 1 },
        { reservationId: reservation.id, leadId: lead.id, kind: "AUDIT", credits: 2 },
      ]);
    });

    // CRAWL succeeds and captures 1 cr; AUDIT stalls
    await creditService.settleStage2Item({
      organizationId: orgId,
      campaignId: camp.id,
      batchId,
      leadId: lead.id,
      kind: "CRAWL",
    });

    const sweep = await creditService.recoverStaleReservations(24);
    expect(sweep.recoveredCount).toBeGreaterThanOrEqual(1);

    // 1 cr captured for CRAWL, 2 cr refunded for stalled AUDIT => balance = 99, reserved = 0
    const acc = await creditRepo.getAccount(orgId);
    expect(acc?.balance).toBe(99);
    expect(acc?.reserved).toBe(0);

    const refreshedRes = await creditRepo.findReservationById(reservation.id);
    expect(refreshedRes?.status).toBe("CAPTURED");
    expect(refreshedRes?.captured).toBe(1);
    await assertLedgerInvariant(orgId);
  }, 60_000);
});

