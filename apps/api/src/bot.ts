import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { timingSafeEqual } from "hono/utils/buffer";
import type { ActivityEvent } from "./activity.js";
import { recordActivity } from "./activity.js";
import type { ActivityKind } from "./rewards.js";
import { ACTIVITY_KINDS } from "./rewards.js";

const MAX_EVENTS = 1000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const parseEvent = (value: unknown): ActivityEvent | undefined => {
  if (!isObject(value)) {
    return undefined;
  }
  const { discordId, kind, start, end } = value;
  if (
    typeof discordId !== "string" ||
    !/^\d{1,20}$/.test(discordId) ||
    !ACTIVITY_KINDS.includes(kind as ActivityKind) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    (start as number) < 0 ||
    (end as number) < (start as number) ||
    (kind === "chat" && start !== end)
  ) {
    return undefined;
  }
  return {
    discordId,
    kind: kind as ActivityKind,
    start: start as number,
    end: end as number,
  };
};

const parseReport = (
  value: unknown
): { reportId: string; events: ActivityEvent[] } | undefined => {
  if (!isObject(value)) {
    return undefined;
  }
  const { reportId, events } = value;
  if (
    typeof reportId !== "string" ||
    reportId.length < 1 ||
    reportId.length > 100 ||
    !Array.isArray(events) ||
    events.length > MAX_EVENTS
  ) {
    return undefined;
  }
  const parsed = events.map(parseEvent);
  if (parsed.some((event) => event === undefined)) {
    return undefined;
  }
  return { reportId, events: parsed as ActivityEvent[] };
};

type AppEnv = { Bindings: Cloudflare.Env };

export const bot = new Hono<AppEnv>();

bot.use(
  bearerAuth<AppEnv>({
    verifyToken: (token, c) =>
      c.env.BOT_API_TOKEN !== "" && timingSafeEqual(token, c.env.BOT_API_TOKEN),
  })
);

bot.post("/activity", async (c) => {
  const report = parseReport(await c.req.json().catch(() => undefined));
  if (report === undefined) {
    return c.json({ error: "invalid_request" }, 400);
  }
  await recordActivity(drizzle(c.env.DB), report, Date.now());
  return c.body(null, 204);
});
