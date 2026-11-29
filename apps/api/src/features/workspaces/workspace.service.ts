import { randomBytes } from "crypto";
import { WorkspaceRepository, WorkspaceView } from "./workspace.repository";

export function agencySlug(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const stem = base.length > 0 ? base : "agency";
  return `${stem}-${randomBytes(3).toString("hex")}`;
}

export class WorkspaceService {
  constructor(private readonly repository: WorkspaceRepository) {}

  async provision(userId: string, sessionId: string, name: string): Promise<WorkspaceView> {
    const existing = await this.repository.findForUser(userId);
    if (existing) {
      await this.repository.setActiveOrganization(sessionId, existing.id);
      return existing;
    }

    const workspace = await this.repository.provisionAtomically(userId, name, agencySlug);
    await this.repository.setActiveOrganization(sessionId, workspace.id);
    return workspace;
  }
}
