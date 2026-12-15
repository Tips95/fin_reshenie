import type { MetadataRoute } from "next";

import { APP_LOGO_MARK, APP_NAME } from "@/lib/brand";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: APP_NAME,
    short_name: "Решение",
    description: "Лиды и касса компании",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#f6f3ef",
    theme_color: "#6e1d32",
    icons: [
      { src: APP_LOGO_MARK, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: APP_LOGO_MARK, sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}
