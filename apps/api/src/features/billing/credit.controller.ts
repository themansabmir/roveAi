import { Request, Response, NextFunction } from "express";
import { UnauthorizedError } from "@core/errors";
import { CreditService } from "./credit.service";
import {
  EstimateAuditSchema,
  EstimateDiscoverySchema,
  EstimateStage1Schema,
  EstimateStage2Schema,
  LedgerQuerySchema,
} from "./credit.schemas";

/**
 * Returns `req.organizationId`, which is set by `requireOrgAccess()` middleware.
 * Throws if missing (should never happen behind the middleware).
 */
function requiredOrg(req: Request): string {
  const orgId = req.organizationId;
  if (!orgId) throw new UnauthorizedError("Organization context required");
  return orgId;
}

export function createBillingController(creditService: CreditService) {
  return {
    /** GET /balance — available balance, reserved credits, lifetime granted. */
    async getBalance(req: Request, res: Response, next: NextFunction) {
      try {
        const orgId = requiredOrg(req);
        const balance = await creditService.getBalance(orgId);
        res.json({ data: balance });
      } catch (err) {
        next(err);
      }
    },

    /** GET /packs — active credit packs sorted by sortOrder. */
    async listPacks(_req: Request, res: Response, next: NextFunction) {
      try {
        const packs = await creditService.listPacks();
        res.json({ data: packs });
      } catch (err) {
        next(err);
      }
    },

    /** GET /ledger — paginated ledger history. */
    async getLedger(req: Request, res: Response, next: NextFunction) {
      try {
        const orgId = requiredOrg(req);
        const { limit, offset } = LedgerQuerySchema.parse(req.query);
        const ledger = await creditService.getLedger(orgId, { limit, offset });
        res.json({ data: ledger });
      } catch (err) {
        next(err);
      }
    },

    /** POST /estimate/stage1 — pre-flight estimation for Stage 1 campaign run. */
    async estimateStage1(req: Request, res: Response, next: NextFunction) {
      try {
        const orgId = requiredOrg(req);
        const input = EstimateStage1Schema.parse(req.body);
        const result = await creditService.estimateStage1(orgId, input);
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },

    /** POST /estimate/stage2 — pre-flight estimation for Stage 2 brief generation. */
    async estimateStage2(req: Request, res: Response, next: NextFunction) {
      try {
        const orgId = requiredOrg(req);
        const input = EstimateStage2Schema.parse(req.body);
        const result = await creditService.estimateStage2(orgId, input);
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },

    /** POST /estimate/discovery — Level 1 pre-flight estimation (Discovery only). */
    async estimateDiscovery(req: Request, res: Response, next: NextFunction) {
      try {
        const orgId = requiredOrg(req);
        const input = EstimateDiscoverySchema.parse(req.body);
        const result = await creditService.estimateDiscovery(orgId, input);
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },

    /** POST /estimate/audit — Level 2 pre-flight estimation (Technical Audit + optional Briefs). */
    async estimateAudit(req: Request, res: Response, next: NextFunction) {
      try {
        const orgId = requiredOrg(req);
        const input = EstimateAuditSchema.parse(req.body);
        const result = await creditService.estimateAudit(orgId, input);
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    },
  };
}
