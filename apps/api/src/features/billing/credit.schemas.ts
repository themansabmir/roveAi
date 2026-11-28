import { z } from "zod";

/** Query parameters for the paginated ledger endpoint. */
export const LedgerQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export type LedgerQuery = z.infer<typeof LedgerQuerySchema>;

// ---------------------------------------------------------------------------
// Phase B — Pre-flight Estimation Schemas
// ---------------------------------------------------------------------------

/** POST /billing/estimate/stage1 */
export const EstimateStage1Schema = z.object({
  maxLeads: z.coerce.number().int().min(1).max(100),
});

export type EstimateStage1Input = z.infer<typeof EstimateStage1Schema>;

/** POST /billing/estimate/stage2 */
export const EstimateStage2Schema = z.object({
  campaignId: z.string().min(1),
  leadIds: z.array(z.string().min(1)).min(1).max(50),
  force: z.boolean().optional(),
});

export type EstimateStage2Input = z.infer<typeof EstimateStage2Schema>;
