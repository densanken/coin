import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { activityReports } from "./activity-reports.js";
import { allowedOrigins, auth, getSessionUserId } from "./auth.js";
import type { Item } from "./items.js";
import { ITEMS } from "./items.js";
import { getBalance } from "./ledger.js";
import { payments } from "./payments.js";
import { findBalanceMismatches } from "./reconcile.js";

type AppEnv = { Bindings: Cloudflare.Env };

export const createApp = (options: { items: Item[] }) => {
  const app = new Hono<AppEnv>();

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.use(
    "*",
    cors({
      origin: (origin, c) =>
        allowedOrigins(c).includes(origin) ? origin : null,
      credentials: true,
      allowMethods: ["GET", "POST"],
      allowHeaders: ["content-type", "idempotency-key"],
    })
  );

  app.route("/auth", auth);
  app.route("/activity-reports", activityReports);
  app.route("/", payments(options.items));

  app.get("/me", async (c) => {
    const userId = await getSessionUserId(c);
    if (userId === undefined) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return c.json({
      id: userId,
      balance: await getBalance(drizzle(c.env.DB), userId),
    });
  });

  return app;
};

export const app = createApp({ items: ITEMS });

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    const mismatches = await findBalanceMismatches(drizzle(env.DB));
    if (mismatches.length > 0) {
      console.error("balance mismatches", mismatches);
    }
  },
} satisfies ExportedHandler<Cloudflare.Env>;
