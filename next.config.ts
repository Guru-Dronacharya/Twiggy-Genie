import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Phase 1 is API-only; keep external server packages clean for pg.
  serverExternalPackages: ["pg"],
};

export default nextConfig;
