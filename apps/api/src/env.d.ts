import type { D1Migration } from "@cloudflare/vitest-plugin";

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      // ID トークンの iss と同じ値（末尾の / まで）
      OIDC_ISSUER: string;
      OIDC_CLIENT_ID: string;
      OIDC_CLIENT_SECRET: string;
      OIDC_REDIRECT_URI: string;
      SESSION_SECRET: string;
      WEB_URL: string;
      // Bot が API を呼ぶときの Bearer トークン
      BOT_API_TOKEN: string;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
