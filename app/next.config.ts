import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // @payagent/agent ships TypeScript source (parse.ts / quote.ts / abis.ts);
  // transpile it like first-party code instead of treating it as node_modules.
  transpilePackages: ["@payagent/agent"],
};
export default nextConfig;
