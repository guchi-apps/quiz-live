import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// テストはworkerdをプロセス内で動かし、固定ポートも共有ファイルも使わない。
// 複数のworktreeで同時に走らせても干渉しない。
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // テストだけで使う値。本番の管理キーはWorkerのSecretに置く
      miniflare: { bindings: { ADMIN_KEY: "test-admin-key" } },
    }),
  ],
});
