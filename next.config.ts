import type { NextConfig } from "next";
import withBundleAnalyzer from "@next/bundle-analyzer";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // Irregular students upload a schedule photo (max 3MB, see app/actions/irregular.ts)
      bodySizeLimit: '4mb',
    },
  },
  serverExternalPackages: ['@sparticuz/chromium', 'puppeteer-core', 'puppeteer'],
  outputFileTracingIncludes: {
    '/api/faculty/[professorId]/pdf': ['./node_modules/@sparticuz/chromium/bin/**'],
    '/api/print/table': ['./node_modules/@sparticuz/chromium/bin/**'],
  },
};

const withAnalyzer = withBundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

export default withAnalyzer(nextConfig);
