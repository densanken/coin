import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { timingSafeEqual } from "hono/utils/buffer";
import type { ActivityEvent } from "./activity.js";
import { ReportConflictError, recordActivity } from "./activity.js";
import { DiscordLinksError, discordLinksFromEnv } from "./links.js";

export const MAX_EVENTS = 1000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isDiscordId = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,20}$/.test(value);

// null は捨てるイベント
const parseEvent = (value: unknown): ActivityEvent | null | undefined => {
  if (!isObject(value)) {
    return undefined;
  }
  const { kind, discordId, start, end, messageAuthorDiscordId } = value;
  if (
    !isDiscordId(discordId) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    (start as number) < 0 ||
    (end as number) < (start as number)
  ) {
    return undefined;
  }
  const span = { discordId, start: start as number, end: end as number };
  switch (kind) {
    case "chat":
      return start === end ? { kind, ...span } : undefined;
    case "voice":
      return { kind, ...span };
    case "reaction":
      if (start !== end) {
        return undefined;
      }
      if (
        messageAuthorDiscordId === undefined ||
        messageAuthorDiscordId === null
      ) {
        return null;
      }
      return isDiscordId(messageAuthorDiscordId)
        ? { kind, ...span, messageAuthorDiscordId }
        : undefined;
    default:
      return undefined;
  }
};

const parseEvents = (value: unknown): ActivityEvent[] | undefined => {
  if (!isObject(value)) {
    return undefined;
  }
  const { events } = value;
  if (!Array.isArray(events) || events.length > MAX_EVENTS) {
    return undefined;
  }
  const parsed = events.map(parseEvent);
  if (parsed.some((event) => event === undefined)) {
    return undefined;
  }
  return parsed.filter((event) => event !== null) as ActivityEvent[];
};

const hashOf = async (events: ActivityEvent[]): Promise<string> => {
  const normalized = events.map((event) =>
    event.kind === "reaction"
      ? [
          event.kind,
          event.discordId,
          event.start,
          event.end,
          event.messageAuthorDiscordId,
        ]
      : [event.kind, event.discordId, event.start, event.end]
  );
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(normalized))
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

type AppEnv = { Bindings: Cloudflare.Env };

export const activityReports = new Hono<AppEnv>();

activityReports.use(
  bearerAuth<AppEnv>({
    verifyToken: (token, c) =>
      c.env.BOT_API_TOKEN !== "" && timingSafeEqual(token, c.env.BOT_API_TOKEN),
  })
);

activityReports.put("/:reportId{[\\w-]{1,100}}", async (c) => {
  const events = parseEvents(await c.req.json().catch(() => undefined));
  if (events === undefined) {
    return c.json({ error: "invalid_request" }, 400);
  }
  try {
    await recordActivity(
      drizzle(c.env.DB),
      discordLinksFromEnv(c.env),
      {
        reportId: c.req.param("reportId"),
        contentHash: await hashOf(events),
        events,
      },
      Date.now
    );
  } catch (error) {
    if (error instanceof ReportConflictError) {
      return c.json({ error: "report_conflict" }, 409);
    }
    if (error instanceof DiscordLinksError) {
      console.error("discord links unavailable", error);
      return c.json({ error: "discord_links_unavailable" }, 503);
    }
    throw error;
  }
  return c.body(null, 204);
});
