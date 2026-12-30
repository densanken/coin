import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { serializeSigned } from "hono/utils/cookie";
import { describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { getBalance, grant } from "./ledger.js";
import { transactions, users } from "./schema.js";

const db = drizzle(env.DB);
const app = createApp({
  items: [{ id: "sticker", name: "ステッカー", price: 30 }],
});

// DB はテスト間で共有される
const account = async (balance = 0) => {
  const id = crypto.randomUUID();
  await db.insert(users).values({ id, oidcSub: crypto.randomUUID() });
  if (balance > 0) {
    await grant(db, {
      toUserId: id,
      amount: balance,
      idempotencyKey: `test:${id}`,
      createdAt: 1_800_000_000,
    });
  }
  return id;
};

const sessionOf = async (userId: string) =>
  (
    await serializeSigned(
      "ccscoin_session",
      JSON.stringify({ userId, exp: 9_999_999_999 }),
      env.SESSION_SECRET
    )
  ).split(";")[0] as string;

const post = async (
  path: string,
  body: unknown,
  options: {
    userId?: string;
    key?: string | null;
    origin?: string | null;
    contentType?: string;
  } = {}
) => {
  const headers: Record<string, string> = {
    "content-type": options.contentType ?? "application/json",
  };
  if (options.userId !== undefined) {
    headers.cookie = await sessionOf(options.userId);
  }
  if (options.origin !== null) {
    headers.origin = options.origin ?? "https://coin.test";
  }
  if (options.key !== null) {
    headers["idempotency-key"] = options.key ?? crypto.randomUUID();
  }
  return app.request(
    path,
    { method: "POST", headers, body: JSON.stringify(body) },
    env
  );
};

describe("POST /transfers", () => {
  it("送金して取引 ID と金額を返し、同じキーと中身なら同じ結果を返す", async () => {
    const [from, to] = [await account(100), await account()];
    const key = crypto.randomUUID();
    const body = { toAccountId: to, amount: 30, memo: "ありがとう" };

    const first = await post("/transfers", body, { userId: from, key });
    const again = await post("/transfers", body, { userId: from, key });

    expect(first.status).toBe(201);
    const result = (await first.json()) as { transactionId: string };
    expect(result).toEqual({ transactionId: expect.any(String), amount: 30 });
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(result);
    expect(await getBalance(db, from)).toBe(70);
    expect(await getBalance(db, to)).toBe(30);
    expect(
      await db
        .select({
          idempotencyKey: transactions.idempotencyKey,
          memo: transactions.memo,
        })
        .from(transactions)
        .where(eq(transactions.id, result.transactionId))
    ).toEqual([
      { idempotencyKey: `transfer:${from}:${key}`, memo: "ありがとう" },
    ]);
  });

  it("同じキーで中身が違えば 409 で、残高は変わらない", async () => {
    const [from, to] = [await account(100), await account()];
    const key = crypto.randomUUID();
    await post(
      "/transfers",
      { toAccountId: to, amount: 30 },
      { userId: from, key }
    );

    const response = await post(
      "/transfers",
      { toAccountId: to, amount: 40 },
      { userId: from, key }
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "idempotency_conflict" });
    expect(await getBalance(db, from)).toBe(70);
  });

  it("キーは送る人ごとに別に扱う", async () => {
    const [a, b, to] = [
      await account(100),
      await account(100),
      await account(),
    ];
    const key = crypto.randomUUID();

    expect(
      (
        await post(
          "/transfers",
          { toAccountId: to, amount: 10 },
          { userId: a, key }
        )
      ).status
    ).toBe(201);
    expect(
      (
        await post(
          "/transfers",
          { toAccountId: to, amount: 20 },
          { userId: b, key }
        )
      ).status
    ).toBe(201);
    expect(await getBalance(db, to)).toBe(30);
  });

  it.each([
    ["自分あて", "self", 10, 400, "self_transfer"],
    ["相手の口座がない", "missing", 10, 404, "recipient_not_found"],
    ["残高が足りない", "other", 101, 422, "insufficient_balance"],
    ["金額が 0", "other", 0, 400, "invalid_request"],
    ["金額が小数", "other", 1.5, 400, "invalid_request"],
  ] as const)(
    "%s ときは断り、残高は変わらない",
    async (_, to, amount, status, error) => {
      const from = await account(100);
      const other = await account();
      const toAccountId =
        to === "self" ? from : to === "other" ? other : crypto.randomUUID();

      const response = await post(
        "/transfers",
        { toAccountId, amount },
        { userId: from }
      );

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
      expect(await getBalance(db, from)).toBe(100);
    }
  );

  it.each([
    ["ログインしていない", { userId: undefined }, 401, "unauthorized"],
    ["Origin がない", { origin: null }, 403, "forbidden"],
    ["Origin が別のサイト", { origin: "https://evil.test" }, 403, "forbidden"],
    [
      "JSON でない",
      { contentType: "text/plain" },
      415,
      "unsupported_media_type",
    ],
    ["冪等キーがない", { key: null }, 400, "idempotency_key_required"],
  ] as const)("%s ときは断る", async (_, options, status, error) => {
    const [from, to] = [await account(100), await account()];

    const response = await post(
      "/transfers",
      { toAccountId: to, amount: 10 },
      { userId: from, ...options }
    );

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(await getBalance(db, from)).toBe(100);
  });

  it("Web のオリジンからの事前確認には Cookie 付きで許可を返す", async () => {
    const response = await app.request(
      "/transfers",
      {
        method: "OPTIONS",
        headers: {
          origin: "https://coin.test",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type, idempotency-key",
        },
      },
      env
    );

    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://coin.test"
    );
    expect(response.headers.get("access-control-allow-credentials")).toBe(
      "true"
    );
  });
});

describe("POST /redemptions", () => {
  it("値段はサーバーの一覧から決め、取引 ID と金額を返す", async () => {
    const userId = await account(100);
    const key = crypto.randomUUID();
    const body = { itemId: "sticker", quantity: 2, price: 1 };

    const first = await post("/redemptions", body, { userId, key });
    const again = await post("/redemptions", body, { userId, key });

    expect(first.status).toBe(201);
    const result = await first.json();
    expect(result).toEqual({
      transactionId: expect.any(String),
      amount: 60,
      itemId: "sticker",
      quantity: 2,
    });
    expect(await again.json()).toEqual(result);
    expect(await getBalance(db, userId)).toBe(40);
  });

  it.each([
    ["品物がない", { itemId: "none", quantity: 1 }, 404, "item_not_found"],
    ["数が 0", { itemId: "sticker", quantity: 0 }, 400, "invalid_request"],
    [
      "残高が足りない",
      { itemId: "sticker", quantity: 4 },
      422,
      "insufficient_balance",
    ],
  ] as const)("%s ときは断る", async (_, body, status, error) => {
    const userId = await account(100);

    const response = await post("/redemptions", body, { userId });

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(await getBalance(db, userId)).toBe(100);
  });
});
