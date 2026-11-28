import { Prisma, PrismaClient } from "@prisma/client";
import type { OrgRole } from "@features/auth/auth.types";
import { loadConfig } from "@core/config";

export interface WorkspaceView {
  id: string;
  name: string;
  slug: string;
  role: OrgRole;
}

export class WorkspaceRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findForUser(userId: string): Promise<WorkspaceView | null> {
    const membership = await this.prisma.membership.findFirst({
      where: { userId },
      include: { organization: true },
      orderBy: { createdAt: "asc" },
    });
    if (!membership) return null;
    return {
      id: membership.organization.id,
      name: membership.organization.name,
      slug: membership.organization.slug,
      role: membership.role,
    };
  }

  /**
   * Acquires a row-level lock on the User row before checking membership or creating
   * the organization, preventing concurrent double-provisioning and duplicate signup bonuses.
   */
  async lockUserForProvision(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "user" WHERE "id" = ${userId} FOR UPDATE`;
  }

  async findForUserInTx(tx: Prisma.TransactionClient, userId: string): Promise<WorkspaceView | null> {
    const membership = await tx.membership.findFirst({
      where: { userId },
      include: { organization: true },
      orderBy: { createdAt: "asc" },
    });
    if (!membership) return null;
    return {
      id: membership.organization.id,
      name: membership.organization.name,
      slug: membership.organization.slug,
      role: membership.role,
    };
  }

  async create(
    input: { userId: string; name: string; slug: string },
    tx?: Prisma.TransactionClient
  ): Promise<WorkspaceView> {
    const client = tx ?? this.prisma;
    const now = new Date();
    const config = loadConfig();
    const bonus = config.SIGNUP_BONUS_CREDITS;

    const organization = await client.organization.create({
      data: {
        name: input.name,
        slug: input.slug,
        createdAt: now,
        memberships: {
          create: {
            userId: input.userId,
            role: "owner",
            createdAt: now,
          },
        },
        ...(bonus > 0
          ? {
              creditAccount: {
                create: {
                  balance: bonus,
                  reserved: 0,
                  lifetimeGranted: bonus,
                },
              },
              creditLedger: {
                create: {
                  kind: "GRANT" as const,
                  amount: bonus,
                  balanceAfter: bonus,
                  reason: "Workspace signup bonus",
                },
              },
            }
          : {
              creditAccount: {
                create: {
                  balance: 0,
                  reserved: 0,
                  lifetimeGranted: 0,
                },
              },
            }),
      },
    });
    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      role: "owner",
    };
  }

  async provisionAtomically(
    userId: string,
    name: string,
    makeSlug: (name: string) => string
  ): Promise<WorkspaceView> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockUserForProvision(tx, userId);

      const existing = await this.findForUserInTx(tx, userId);
      if (existing) {
        return existing;
      }

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await this.create({ userId, name, slug: makeSlug(name) }, tx);
        } catch (err) {
          if (!this.isUniqueViolation(err) || attempt === 2) throw err;
        }
      }
      throw new Error("Could not create workspace");
    });
  }

  async setActiveOrganization(sessionId: string, organizationId: string): Promise<void> {
    await this.prisma.session.update({
      where: { id: sessionId },
      data: { activeOrganizationId: organizationId },
    });
  }

  isUniqueViolation(err: unknown): boolean {
    return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
  }
}
