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
import { BadRequestError, ConflictError, ForbiddenError } from "@core/errors";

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
            isFrozen: false,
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
    expect(account?.isFrozen).toBe(false);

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

  it("handles exceptional overage: debits balance into negative, freezes account, and unfreezes on grant", async () => {
    const orgId = await createTestWallet(50);

    const res = await creditService.reserve({
      organizationId: orgId,
      idempotencyKey: `test:res:${Date.now()}:5`,
      estimatedCredits: 50,
    });

    let account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(0);
    expect(account?.reserved).toBe(50);

    // Actual usage exceeds reservation by 25 credits
    const committed = await creditService.commit({
      organizationId: orgId,
      reservationId: res.id,
      actualCredits: 75,
      reason: "Overage incurred",
    });

    expect(committed.status).toBe("CAPTURED");
    expect(committed.captured).toBe(75);

    account = await creditRepo.getAccount(orgId);
    expect(account?.balance).toBe(-25);
    expect(account?.reserved).toBe(0);
    expect(account?.isFrozen).toBe(true);
    expect(account?.frozenAt).not.toBeNull();

    // Invariant holds even when balance is negative!
    await assertLedgerInvariant(orgId);

    // Subsequent reservation must be rejected while frozen
    await expect(
      creditService.reserve({
        organizationId: orgId,
        idempotencyKey: `test:res:${Date.now()}:blocked`,
        estimatedCredits: 10,
      })
    ).rejects.toThrow(ForbiddenError);

    // Grant credits to clear the negative balance
    const restored = await creditService.grant({
      organizationId: orgId,
      amount: 100,
      reason: "Payment to clear negative balance",
      isPurchase: true,
    });

    expect(restored.balance).toBe(75); // -25 + 100 = 75
    expect(restored.isFrozen).toBe(false);
    expect(restored.frozenAt).toBeNull();
    await assertLedgerInvariant(orgId);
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
    expect(sweep.recoveredCount).toBe(1);

    // Abandoned reservation was released
    const checkAbandoned = await creditRepo.findReservationById(abandoned.id);
    expect(checkAbandoned?.status).toBe("RELEASED");

    // Active reservation was protected and remained OPEN
    const checkActive = await creditRepo.findReservationById(activeRes.id);
    expect(checkActive?.status).toBe("OPEN");

    await assertLedgerInvariant(orgId);
  });
});

