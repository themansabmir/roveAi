import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

interface PackageDefinition {
  code: string;
  name: string;
  credits: number;
  priceCents: number;
  currency: string;
  active: boolean;
  sortOrder: number;
}

export const CREDIT_PACKAGES: PackageDefinition[] = [
  {
    code: "starter",
    name: "Starter",
    credits: 1500,
    priceCents: 1900,
    currency: "usd",
    active: true,
    sortOrder: 1,
  },
  {
    code: "pro",
    name: "Pro",
    credits: 5000,
    priceCents: 4900,
    currency: "usd",
    active: true,
    sortOrder: 2,
  },
  {
    code: "agency",
    name: "Agency",
    credits: 20000,
    priceCents: 14900,
    currency: "usd",
    active: true,
    sortOrder: 3,
  },
];

export async function seedPackages(prisma: PrismaClient): Promise<void> {
  console.log("Seeding credit packages...");
  for (const pack of CREDIT_PACKAGES) {
    const upserted = await prisma.creditPack.upsert({
      where: { code: pack.code },
      create: {
        code: pack.code,
        name: pack.name,
        credits: pack.credits,
        priceCents: pack.priceCents,
        currency: pack.currency,
        active: pack.active,
        sortOrder: pack.sortOrder,
      },
      update: {
        name: pack.name,
        credits: pack.credits,
        priceCents: pack.priceCents,
        currency: pack.currency,
        active: pack.active,
        sortOrder: pack.sortOrder,
      },
    });
    console.log(`- Upserted package: ${upserted.code} (${upserted.name}, ${upserted.credits} credits, $${upserted.priceCents / 100})`);
  }
  console.log("Credit packages seeded successfully.");
}

async function main(): Promise<void> {
  const connectionString = process.env["DATABASE_URL"];
  if (!connectionString) {
    console.error("DATABASE_URL is required.");
    process.exit(1);
  }
  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });
  try {
    await seedPackages(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Failed to seed packages:", err);
    process.exit(1);
  });
}

