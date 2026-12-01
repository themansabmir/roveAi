import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import { billingRouter } from "./credit.routes";
import { errorHandler } from "../../middleware/errorHandler";
import { PaymentRequiredError } from "@core/errors";
import type { PrismaClient } from "@prisma/client";

function createTestApp(opts: {
  authenticated?: boolean;
  orgIds?: string[];
  platformRole?: "SUPER_ADMIN" | "MEMBER" | "SUPPORT" | null;
  isSuperAdmin?: boolean;
  prisma?: unknown;
}) {
  const app = express();
  app.use(express.json());

  // Inject mock auth context (simulates attachSession middleware)
  app.use((req, _res, next) => {
    if (opts.authenticated !== false) {
      req.auth = {
        user: {
          id: "user_1",
          email: "test@example.com",
          name: "Test User",
          emailVerified: true,
          image: null,
          platformRole: opts.platformRole ?? null,
          isSuperAdmin: opts.isSuperAdmin ?? false,
        },
        session: {
          id: "sess_1",
          userId: "user_1",
          activeOrganizationId: opts.orgIds?.[0] ?? null,
        },
        memberships: (opts.orgIds ?? ["org_1"]).map((organizationId) => ({
          id: `mem_${organizationId}`,
          organizationId,
          role: "owner" as const,
        })),
        platformRole: opts.platformRole ?? null,
        isSuperAdmin: opts.isSuperAdmin ?? false,
      };
    }
    next();
  });

  const mockPrisma = (opts.prisma ?? {
    creditAccount: {
      findUnique: vi.fn().mockResolvedValue({
        id: "ca_1",
        organizationId: "org_1",
        balance: 120,
        reserved: 30,
        lifetimeGranted: 200,
        updatedAt: new Date(),
      }),
    },
    creditPack: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "pack_1",
          code: "starter",
          name: "Starter",
          credits: 1500,
          priceCents: 2900,
          currency: "usd",
          sortOrder: 1,
        },
      ]),
    },
    creditLedger: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "led_1",
          organizationId: "org_1",
          kind: "GRANT",
          amount: 50,
          balanceAfter: 50,
          reservationId: null,
          usageEventId: null,
          paymentId: null,
          reason: "Workspace signup bonus",
          createdAt: new Date(),
        },
      ]),
      count: vi.fn().mockResolvedValue(1),
    },
    creditReservation: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { uncovered: 0 } }),
    },
    usageEvent: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: 150 } }),
    },
    organization: {
      findUnique: vi.fn().mockResolvedValue({ mapsRecordLimit: 1000 }),
    },
    campaignLead: {
      count: vi.fn().mockResolvedValue(3),
    },
  }) as unknown as PrismaClient;

  app.use("/api/organizations/:organizationId/billing", billingRouter({ prisma: mockPrisma }));

  // Test route to verify PaymentRequiredError HTTP 402 formatting
  app.get("/api/test-402", (_req, _res, next) => {
    next(
      new PaymentRequiredError("Insufficient credits", {
        required: 50,
        available: 10,
        shortfall: 40,
      })
    );
  });

  app.use(errorHandler());
  return app;
}

describe("Billing HTTP Routes", () => {
  it("rejects unauthenticated requests with 401", async () => {
    const app = createTestApp({ authenticated: false });
    const res = await request(app).get("/api/organizations/org_1/billing/balance");
    expect(res.status).toBe(401);
  });

  it("rejects non-member requests with 403", async () => {
    const app = createTestApp({ orgIds: ["org_other"] });
    const res = await request(app).get("/api/organizations/org_1/billing/balance");
    expect(res.status).toBe(403);
  });

  it("GET /balance returns balance, reserved, and lifetimeGranted", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app).get("/api/organizations/org_1/billing/balance");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      balance: 120,
      reserved: 30,
      lifetimeGranted: 200,
    });
  });

  it("GET /balance returns 500 when wallet is missing (no auto-creation)", async () => {
    const app = createTestApp({
      orgIds: ["org_1"],
      prisma: {
        creditAccount: { findUnique: vi.fn().mockResolvedValue(null) },
      },
    });
    const res = await request(app).get("/api/organizations/org_1/billing/balance");
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("INTERNAL_ERROR");
  });

  it("GET /packs returns active credit packs", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app).get("/api/organizations/org_1/billing/packs");
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].code).toBe("starter");
  });

  it("GET /ledger returns paginated ledger items with total, limit, offset", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app).get("/api/organizations/org_1/billing/ledger?limit=10&offset=0");
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(1);
    expect(res.body.data.limit).toBe(10);
    expect(res.body.data.offset).toBe(0);
    expect(res.body.data.items).toHaveLength(1);
  });

  it("GET /ledger rejects invalid pagination query params with 400", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app).get("/api/organizations/org_1/billing/ledger?limit=0");
    expect(res.status).toBe(400);
  });

  it("formats PaymentRequiredError as HTTP 402 with PAYMENT_REQUIRED code", async () => {
    const app = createTestApp({});
    const res = await request(app).get("/api/test-402");
    expect(res.status).toBe(402);
    expect(res.body).toEqual({
      error: {
        code: "PAYMENT_REQUIRED",
        message: "Insufficient credits",
        details: {
          required: 50,
          available: 10,
          shortfall: 40,
        },
      },
    });
  });

  // -------------------------------------------------------------------------
  // Phase B — Pre-flight Estimation Routes
  // -------------------------------------------------------------------------

  it("POST /estimate/stage1 returns breakdown and sufficient=true when balance covers cost", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/stage1")
      .send({ maxLeads: 10 });

    expect(res.status).toBe(200);
    // 10 * (1 + 8 + 2) = 110 <= 120
    expect(res.body.data.estimation.totalCredits).toBe(110);
    expect(res.body.data.estimation.breakdown.mapsCredits).toBe(10);
    expect(res.body.data.preflight).toEqual({
      estimatedCredits: 110,
      availableCredits: 120,
      remainingAfter: 10,
      shortfall: 0,
      sufficient: true,
      needsReconciliation: false,
    });
    expect(res.body.data.quota).toEqual({
      limit: 1000,
      used: 150,
      remaining: 850,
      requested: 10,
      sufficient: true,
    });
  });

  it("POST /estimate/stage1 returns sufficient=false and shortfall when balance is insufficient", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/stage1")
      .send({ maxLeads: 20 });

    expect(res.status).toBe(200);
    // 20 * 11 = 220 > 120 => shortfall = 100
    expect(res.body.data.estimation.totalCredits).toBe(220);
    expect(res.body.data.preflight.sufficient).toBe(false);
    expect(res.body.data.preflight.shortfall).toBe(100);
  });

  it("POST /estimate/stage1 returns needsReconciliation=true when uncovered > 0", async () => {
    const app = createTestApp({
      orgIds: ["org_1"],
      prisma: {
        creditAccount: {
          findUnique: vi.fn().mockResolvedValue({
            id: "ca_1",
            organizationId: "org_1",
            balance: 500,
            reserved: 0,
            lifetimeGranted: 500,
            updatedAt: new Date(),
          }),
        },
        creditReservation: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { uncovered: 25 } }),
        },
        usageEvent: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
        },
        organization: {
          findUnique: vi.fn().mockResolvedValue({ mapsRecordLimit: 1000 }),
        },
      },
    });
    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/stage1")
      .send({ maxLeads: 5 });

    expect(res.status).toBe(200);
    expect(res.body.data.preflight.sufficient).toBe(false);
    expect(res.body.data.preflight.needsReconciliation).toBe(true);
    expect(res.body.data.preflight.shortfall).toBe(25);
  });

  it("POST /estimate/stage1 rejects invalid maxLeads with 400", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/stage1")
      .send({ maxLeads: 0 });
    expect(res.status).toBe(400);
  });

  it("POST /estimate/stage2 returns eligible count * 5 and preflight status", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/stage2")
      .send({ campaignId: "camp_1", leadIds: ["lead_1", "lead_2", "lead_3"] });

    expect(res.status).toBe(200);
    // 3 * 5 = 15 <= 120
    expect(res.body.data.estimation).toEqual({
      totalCredits: 15,
      eligibleLeadCount: 3,
      creditsPerBrief: 5,
    });
    expect(res.body.data.preflight.sufficient).toBe(true);
    expect(res.body.data.preflight.remainingAfter).toBe(105);
  });

  it("POST /estimate/stage2 rejects empty leadIds with 400", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/stage2")
      .send({ campaignId: "camp_1", leadIds: [] });
    expect(res.status).toBe(400);
  });

  it("POST /estimate/discovery returns 1 credit per lead and quota status", async () => {
    const app = createTestApp({ orgIds: ["org_1"] });
    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/discovery")
      .send({ maxLeads: 15 });

    expect(res.status).toBe(200);
    expect(res.body.data.estimation).toEqual({
      totalCredits: 15,
      breakdown: {
        mapsRecords: 15,
        mapsCredits: 15,
        creditsPerLead: 1,
      },
    });
    expect(res.body.data.preflight.sufficient).toBe(true);
    expect(res.body.data.preflight.remainingAfter).toBe(105);
    expect(res.body.data.quota.sufficient).toBe(true);
  });

  it("POST /estimate/audit computes Crawl (1 cr) + PSI (2 cr) and handles retryFailedOnly", async () => {
    const app = createTestApp({
      orgIds: ["org_1"],
      prisma: {
        creditAccount: {
          findUnique: vi.fn().mockResolvedValue({
            id: "ca_1",
            organizationId: "org_1",
            balance: 120,
            reserved: 0,
            lifetimeGranted: 200,
            updatedAt: new Date(),
          }),
        },
        creditReservation: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { uncovered: 0 } }),
        },
        campaignLead: {
          count: vi.fn().mockResolvedValue(2),
          findMany: vi.fn().mockResolvedValue([
            {
              id: "lead_1",
              // Crawl passed, PSI failed -> only PSI (2 cr) needed
              audits: [
                { module: "TECHNICAL_SEO", status: "COMPLETED" },
                { module: "WEBSITE_EXPERIENCE", status: "COMPLETED" },
                { module: "PERFORMANCE", status: "FAILED" },
              ],
            },
            {
              id: "lead_2",
              // Crawl failed, PSI passed -> only Crawl (1 cr) needed
              audits: [
                { module: "TECHNICAL_SEO", status: "FAILED" },
                { module: "WEBSITE_EXPERIENCE", status: "FAILED" },
                { module: "PERFORMANCE", status: "COMPLETED" },
              ],
            },
            {
              id: "lead_3",
              // Both passed -> 0 cr needed
              audits: [
                { module: "TECHNICAL_SEO", status: "COMPLETED" },
                { module: "WEBSITE_EXPERIENCE", status: "COMPLETED" },
                { module: "PERFORMANCE", status: "COMPLETED" },
              ],
            },
          ]),
        },
      },
    });

    const res = await request(app)
      .post("/api/organizations/org_1/billing/estimate/audit")
      .send({
        campaignId: "camp_1",
        leadIds: ["lead_1", "lead_2", "lead_3"],
        tools: ["CRAWL", "PERFORMANCE"],
        retryFailedOnly: true,
      });

    expect(res.status).toBe(200);
    // 1 crawl (1 cr) + 1 PSI (2 cr) = 3 cr total across 2 eligible leads
    expect(res.body.data.estimation).toEqual({
      totalCredits: 3,
      breakdown: {
        leadCount: 2,
        crawlRuns: 1,
        crawlCredits: 1,
        psiRuns: 1,
        psiCredits: 2,
        aiBriefCount: 0,
        aiBriefCredits: 0,
        creditsPerLead: 3,
      },
    });
    expect(res.body.data.preflight.sufficient).toBe(true);
    expect(res.body.data.preflight.remainingAfter).toBe(117);
  });
});
