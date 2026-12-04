import type { NextConfig } from 'next';

const config: NextConfig = {
    // The core package ships TypeScript source; Next compiles it.
    transpilePackages: ['@approval-gateway/core'],
    // Native module: load it from node_modules at runtime instead of bundling it.
    serverExternalPackages: ['better-sqlite3']
};

export default config;
