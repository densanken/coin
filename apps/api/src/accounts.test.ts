import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, it } from "vitest";
import { ensureAccount } from "./accounts.js";
import { getBalance } from "./ledger.js";
import { transactions, users } from "./schema.js";

const db = drizzle(env.DB);
// DB はテスト間で共有される
const sub = () => crypto.randomUUID();

it("初めてのログインで口座を作り、登録ボーナスを 1 回だけ付ける", async () => {
  const oidcSub = sub();

  const userId = await ensureAccount(db, oidcSub, 1_800_000_000);

  expect(
    await db.select().from(users).where(eq(users.id, userId)).get()
  ).toEqual({ id: userId, oidcSub });
  expect(
    await db
      .select({
        idempotencyKey: transactions.idempotencyKey,
        fromUserId: transactions.fromUserId,
        amount: transactions.amount,
        memo: transactions.memo,
        createdAt: transactions.createdAt,
      })
      .from(transactions)
      .where(eq(transactions.toUserId, userId))
  ).toEqual([
    {
      idempotencyKey: `signup_bonus:${userId}`,
      fromUserId: null,
      amount: 1000,
      memo: "登録ボーナス",
      createdAt: 1_800_000_000,
    },
  ]);
});

it("2 回目以降は同じ口座を返し、ボーナスは増えない", async () => {
  const oidcSub = sub();
  const userId = await ensureAccount(db, oidcSub, 1_800_000_000);

  expect(await ensureAccount(db, oidcSub, 1_800_000_100)).toBe(userId);
  expect(
    await Promise.all([
      ensureAccount(db, oidcSub, 1_800_000_200),
      ensureAccount(db, oidcSub, 1_800_000_200),
    ])
  ).toEqual([userId, userId]);

  expect(await getBalance(db, userId)).toBe(1000);
});

it("同時に初めてのログインが来ても口座とボーナスは 1 つ", async () => {
  const oidcSub = sub();

  const [a, b] = await Promise.all([
    ensureAccount(db, oidcSub, 1_800_000_000),
    ensureAccount(db, oidcSub, 1_800_000_000),
  ]);

  expect(a).toBe(b);
  expect(await getBalance(db, a)).toBe(1000);
});
