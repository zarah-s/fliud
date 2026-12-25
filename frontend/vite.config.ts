import { defineConfig, loadEnv } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";

function seoPlugin(siteUrl: string): Plugin {
  return {
    name: "handlepay-seo",
    transformIndexHtml(html) {
      let next = html;
      if (siteUrl) {
        next = next.replaceAll("__SITE_URL__", siteUrl);
      } else {
        next = next.replace(
          /\n?\s*<!-- site-url-only:start -->[\s\S]*?<!-- site-url-only:end -->/g,
          "",
        );
      }
      next = next.replace(/\n?\s*<!-- site-url-only:(?:start|end) -->/g, "");
      return next.replaceAll("__OG_IMAGE_URL__", `${siteUrl}/og-image.png`);
    },
    generateBundle() {
      if (!siteUrl) return;
      this.emitFile({
        type: "asset",
        fileName: "sitemap.xml",
        source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${siteUrl}/</loc>\n    <changefreq>weekly</changefreq>\n    <priority>1.0</priority>\n  </url>\n</urlset>\n`,
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const siteUrl = (env.VITE_SITE_URL ?? "").trim().replace(/\/+$/, "");

  return {
    plugins: [react(), seoPlugin(siteUrl)],
    define: {
      global: "globalThis",
    },
    server: {
      port: 5173,
      proxy: {
        "/api": {
          target: "http://127.0.0.1:8788",
          changeOrigin: true,
        },
      },
    },
    preview: {
      port: 4173,
      proxy: {
        "/api": {
          target: "http://127.0.0.1:8788",
          changeOrigin: true,
        },
      },
    },
  };
});
