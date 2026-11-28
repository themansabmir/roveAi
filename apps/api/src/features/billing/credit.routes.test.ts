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
});
