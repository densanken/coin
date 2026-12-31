import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { getSessionUserId, isAllowedOrigin } from "./auth.js";
import type { Item } from "./items.js";
import type { Recorded } from "./ledger.js";
import { consume, IdempotencyKeyConflictError, transfer } from "./ledger.js";
import { users } from "./schema.js";

type AppEnv = {
  Bindings: Cloudflare.Env;
  Variables: { userId: string; idempotencyKey: string; body: unknown };
};

const MAX_AMOUNT = 1_000_000_000;
const MAX_QUANTITY = 100;
const MAX_MEMO_LENGTH = 200;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isCount = (value: unknown, max: number): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) > 0 &&
  (value as number) <= max;

export const payments = (items: Item[]) => {
  const itemOf = new Map(items.map((item) => [item.id, item]));
  const app = new Hono<AppEnv>();

  const member = createMiddleware<AppEnv>(async (c, next) => {
    const userId = await getSessionUserId(c);
    if (userId === undefined) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!isAllowedOrigin(c)) {
      return c.json({ error: "forbidden" }, 403);
    }
    if (!c.req.header("content-type")?.startsWith("application/json")) {
      return c.json({ error: "unsupported_media_type" }, 415);
    }
    const idempotencyKey = c.req.header("idempotency-key");
    if (
      idempotencyKey === undefined ||
      !/^[\w-]{1,100}$/.test(idempotencyKey)
    ) {
      return c.json({ error: "idempotency_key_required" }, 400);
    }
    c.set("userId", userId);
    c.set("idempotencyKey", idempotencyKey);
    c.set("body", await c.req.json().catch(() => undefined));
    return next();
  });

  const respond = async (
    result: () => Promise<Recorded | { status: "insufficient_balance" }>,
    body: Record<string, unknown>
  ) => {
    try {
      const recorded = await result();
      if (recorded.status === "insufficient_balance") {
        return { error: "insufficient_balance", status: 422 } as const;
      }
      return {
        ok: { transactionId: recorded.transactionId, ...body },
      } as const;
    } catch (error) {
      if (error instanceof IdempotencyKeyConflictError) {
        return { error: "idempotency_conflict", status: 409 } as const;
      }
      throw error;
    }
  };

  app.post("/transfers", member, async (c) => {
    const userId = c.get("userId");
    const body = c.get("body");
    if (!isObject(body)) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const { toAccountId, amount, memo } = body;
    if (
      typeof toAccountId !== "string" ||
      toAccountId.length > 100 ||
      !isCount(amount, MAX_AMOUNT) ||
      (memo !== undefined &&
        (typeof memo !== "string" || memo.length > MAX_MEMO_LENGTH))
    ) {
      return c.json({ error: "invalid_request" }, 400);
    }
    if (toAccountId === userId) {
      return c.json({ error: "self_transfer" }, 400);
    }
    const db = drizzle(c.env.DB);
    const recipient = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, toAccountId))
      .get();
    if (!recipient) {
      return c.json({ error: "recipient_not_found" }, 404);
    }
    const result = await respond(
      () =>
        transfer(db, {
          fromUserId: userId,
          toUserId: toAccountId,
          amount,
          memo: memo === "" ? undefined : memo,
          idempotencyKey: `transfer:${userId}:${c.get("idempotencyKey")}`,
          createdAt: Math.floor(Date.now() / 1000),
        }),
      { amount }
    );
    return "ok" in result
      ? c.json(result.ok, 201)
      : c.json({ error: result.error }, result.status);
  });

  app.post("/redemptions", member, async (c) => {
    const userId = c.get("userId");
    const body = c.get("body");
    if (!isObject(body)) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const { itemId, quantity } = body;
    if (typeof itemId !== "string" || !isCount(quantity, MAX_QUANTITY)) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const item = itemOf.get(itemId);
    if (item === undefined) {
      return c.json({ error: "item_not_found" }, 404);
    }
    const amount = item.price * quantity;
    const result = await respond(
      () =>
        consume(drizzle(c.env.DB), {
          fromUserId: userId,
          amount,
          memo: `${item.name} × ${quantity}`,
          idempotencyKey: `redemption:${userId}:${c.get("idempotencyKey")}`,
          createdAt: Math.floor(Date.now() / 1000),
        }),
      { amount, itemId, quantity }
    );
    return "ok" in result
      ? c.json(result.ok, 201)
      : c.json({ error: result.error }, result.status);
  });

  return app;
};
