import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: '/control/:path*', headers: [
      { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
      { key: 'Referrer-Policy', value: 'no-referrer' },
    ] }];
  },
  // Self-contained server bundle for the Docker image (Vercel deploys work the same with it on).
  output: 'standalone',
  env: {
    NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA || process.env.ELROY_BUILD_ID || 'dev',
  },
};

export default nextConfig;
