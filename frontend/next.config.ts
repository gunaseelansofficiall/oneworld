import type { NextConfig } from 'next';
import fs from 'fs';
import path from 'path';

/**
 * Derive ONLY safe public frontend configuration (NEXT_PUBLIC_API_URL) from backend/.env.
 * Never exposes backend secrets, JWT keys, database URLs, or TBO credentials to the browser.
 */
function loadPublicApiUrlFromBackendLocalEnv(): string {
  if (process.env.NEXT_PUBLIC_API_URL?.trim()) {
    return process.env.NEXT_PUBLIC_API_URL.trim();
  }
  const candidate = path.resolve(process.cwd(), '..', 'backend', '.env');
  try {
    if (fs.existsSync(candidate)) {
      const content = fs.readFileSync(candidate, 'utf8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('NEXT_PUBLIC_API_URL=')) {
          const value = line.slice('NEXT_PUBLIC_API_URL='.length).trim();
          if (value) return value;
        }
      }
    }
  } catch {
    // Fallback to safe local default below
  }
  return 'http://localhost:4001/api/v1';
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  env: {
    NEXT_PUBLIC_API_URL: loadPublicApiUrlFromBackendLocalEnv(),
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
    ],
  },
  async redirects() {
    return [
      {
        source: '/wallet',
        destination: '/customer/wallet',
        permanent: false,
      },
      {
        source: '/bookings',
        destination: '/customer/bookings',
        permanent: false,
      },
      {
        source: '/business/flights',
        destination: '/agency/flights',
        permanent: false,
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
