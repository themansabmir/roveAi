import { z } from "zod";

/** Query parameters for the paginated ledger endpoint. */
export const LedgerQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export type LedgerQuery = z.infer<typeof LedgerQuerySchema>;
