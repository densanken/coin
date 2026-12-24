import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { auth, getSessionUserId } from "./auth.js";
import { bot } from "./bot.js";
import { getBalance } from "./ledger.js";
import { findBalanceMismatches } from "./reconcile.js";

export const app = new Hono<{ Bindings: Cloudflare.Env }>();

app.get("/health", (c) => c.json({ status: "ok" }));

app.route("/auth", auth);
app.route("/bot", bot);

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

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    const mismatches = await findBalanceMismatches(drizzle(env.DB));
    if (mismatches.length > 0) {
      console.error("balance mismatches", mismatches);
    }
  },
} satisfies ExportedHandler<Cloudflare.Env>;
