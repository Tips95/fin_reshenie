/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
  async rewrites() {
    if (process.env.NODE_ENV === "production") {
      return [];
    }

    // BACKEND_DEV_URL позволяет смотреть локальную сборку на удалённом API:
    // прокси идёт через сервер Next, поэтому CORS не мешает.
    const target =
      process.env.BACKEND_DEV_URL ||
      `http://localhost:${process.env.BACKEND_DEV_PORT || "8000"}`;

    return [
      {
        source: "/api/:path*",
        destination: `${target.replace(/\/$/, "")}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
