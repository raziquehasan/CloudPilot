CREATE TYPE "RepositorySourceType" AS ENUM ('GITHUB_APP', 'PUBLIC_GIT');

ALTER TABLE "repositories"
  ADD COLUMN "sourceType" "RepositorySourceType" NOT NULL DEFAULT 'GITHUB_APP',
  ADD COLUMN "canonicalUrl" TEXT,
  ADD COLUMN "importedCommitSha" VARCHAR(40),
  ADD CONSTRAINT "repositories_public_git_source_check" CHECK (
    "sourceType" <> 'PUBLIC_GIT' OR (
      "provider" = 'GITHUB' AND NOT "isPrivate"
      AND "externalId" ~ '^[1-9][0-9]{0,19}$'
      AND "fullName" IS NOT NULL AND "githubOwnerLogin" IS NOT NULL
      AND "canonicalUrl" IS NOT NULL AND "canonicalUrl" = 'https://github.com/' || "fullName"
      AND "defaultBranch" IS NOT NULL AND "selectedBranch" IS NOT NULL
      AND "importedCommitSha" IS NOT NULL AND "importedCommitSha" ~ '^[a-f0-9]{40}$'
      AND "installationId" IS NULL AND "installationWorkspaceId" IS NULL
      AND "cloneUrlCiphertext" IS NULL
    )
  );
