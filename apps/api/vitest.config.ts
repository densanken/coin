import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          OIDC_ISSUER: "https://auth.test/",
          OIDC_CLIENT_ID: "ccscoin-test",
          OIDC_CLIENT_SECRET: "test-client-secret",
          OIDC_REDIRECT_URI: "https://coin.test/auth/callback",
          SESSION_SECRET: "test-session-secret",
          WEB_URL: "https://coin.test/",
          BOT_API_TOKEN: "test-bot-token",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./src/test-setup.ts"],
  },
});
