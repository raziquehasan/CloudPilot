import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "globals.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default function config(phase: string): NextConfig {
  if (
    process.env.NEXT_PUBLIC_EDGE !== "true" ||
    (phase !== PHASE_PRODUCTION_BUILD && phase !== PHASE_PRODUCTION_SERVER)
  ) return nextConfig;

  const release = process.env.CLOUDPILOT_RELEASE_ID;
  if (!release || !/^[a-f0-9]{40}-[1-9][0-9]*-[1-9][0-9]*$/.test(release)) {
    throw new Error("Set CLOUDPILOT_RELEASE_ID to <commit>-<run>-<attempt> for the public build.");
  }
  if (process.env.NEXT_PUBLIC_API_URL !== "https://getcloudpilot.in") {
    throw new Error("The public build requires NEXT_PUBLIC_API_URL=https://getcloudpilot.in.");
  }

  return {
    ...nextConfig,
    assetPrefix: `https://d2a6s42jlrl91n.cloudfront.net/assets/${release}`,
    generateBuildId: async () => release,
  };
}
