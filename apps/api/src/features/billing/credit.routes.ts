import { Router } from "express";
import { PrismaClient } from "@prisma/client";
import { requireAuth } from "../../middleware/session";
import { requireOrgAccess } from "../../middleware/rbac";
import { validate } from "../../middleware/validate";
import { CreditRepository } from "./credit.repository";
import { CreditService } from "./credit.service";
import { createBillingController } from "./credit.controller";
import {
  EstimateAuditSchema,
  EstimateDiscoverySchema,
  EstimateStage1Schema,
  EstimateStage2Schema,
  LedgerQuerySchema,
} from "./credit.schemas";

export function billingRouter(deps: { prisma: PrismaClient }): Router {
  const router = Router({ mergeParams: true });
  const creditRepo = new CreditRepository(deps.prisma);
  const creditService = new CreditService(creditRepo);
  const ctrl = createBillingController(creditService);

  // All billing routes require authentication + org membership
  router.use(requireAuth(), requireOrgAccess());

  router.get("/balance", ctrl.getBalance);
  router.get("/packs", ctrl.listPacks);
  router.get("/ledger", validate(LedgerQuerySchema, "query"), ctrl.getLedger);
  router.post("/estimate/stage1", validate(EstimateStage1Schema, "body"), ctrl.estimateStage1);
  router.post("/estimate/stage2", validate(EstimateStage2Schema, "body"), ctrl.estimateStage2);
  router.post("/estimate/discovery", validate(EstimateDiscoverySchema, "body"), ctrl.estimateDiscovery);
  router.post("/estimate/audit", validate(EstimateAuditSchema, "body"), ctrl.estimateAudit);

  return router;
}
