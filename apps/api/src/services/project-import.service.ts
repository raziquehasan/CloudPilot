import type { Prisma } from "@cloudpilot/database";

export async function createImportedProject(tx: Prisma.TransactionClient, input: {
  workspaceId: string;
  name: string;
  description: string;
  repository: Prisma.RepositoryCreateWithoutProjectInput;
}) {
  const { workspaceId, name, description, repository } = input;
  // Serialize slug allocation across both repository import modes.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`project-import:${workspaceId}`}))`;
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "project";
  let slug = base;
  let suffix = 2;
  while (await tx.project.findUnique({ where: { workspaceId_slug: { workspaceId, slug } }, select: { id: true } })) {
    slug = `${base}-${suffix++}`;
  }
  return tx.project.create({
    data: { workspaceId, name, slug, description, repository: { create: repository } },
    select: { id: true, name: true, slug: true, createdAt: true, repository: {
      select: { fullName: true, selectedBranch: true, defaultBranch: true, language: true, isPrivate: true },
    } },
  });
}
