import type { NextConfig } from "next";

// Content Security Policy. Next.js injects inline bootstrap scripts and the app uses inline style attributes,
// so 'unsafe-inline' stays for script and style (a nonce setup would need dynamic rendering for every page).
// What it still blocks: scripts/styles/frames/objects from other origins, <base> hijacking, framing, and form posts to other sites.
// Google Fonts (layout.tsx) and the GitHub-hosted logo (sidebar) are the only third-party origins the app loads.
const isDev = process.env.NODE_ENV !== "production";
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  // One year, all subdomains. Safe to enable: the app is already HTTPS-only through the platform domain.
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=()" }
];

function resolveProxyTarget(): string {
  const explicit = process.env.API_PROXY_TARGET?.trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  if (process.env.NODE_ENV !== "production") return "http://localhost:4000";
  throw new Error("API_PROXY_TARGET is required for production builds.");
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      { source: "/(.*)", headers: securityHeaders },
      // Shared invoices are private: never cached by browsers or proxies, never indexed, and the token never leaks through the Referer header.
      { source: "/r/:token*", headers: [
        { key: "Cache-Control", value: "no-store, private, max-age=0" },
        { key: "Pragma", value: "no-cache" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }
      ] }
    ];
  },
  async rewrites() {
    const target = resolveProxyTarget();
    return [{ source: "/api/:path*", destination: `${target}/api/:path*` }];
  }
};

export default nextConfig;
