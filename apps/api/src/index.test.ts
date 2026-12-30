import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, it, vi } from "vitest";
import worker from "./index.js";
import { grant } from "./ledger.js";
import { balances, users } from "./schema.js";

it("scheduled は残高のずれをエラーログに出す", async () => {
  const db = drizzle(env.DB);
  const userId = crypto.randomUUID();
  await db.insert(users).values({ id: userId });
  await grant(db, {
    toUserId: userId,
    amount: 10,
    idempotencyKey: userId,
    createdAt: 1_800_000_000,
  });
  await db
    .update(balances)
    .set({ balance: 999 })
    .where(eq(balances.userId, userId));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  await worker.scheduled(createScheduledController(), env);

  expect(error).toHaveBeenCalledWith(
    "balance mismatches",
    expect.arrayContaining([{ userId, stored: 999, computed: 10 }])
  );
  error.mockRestore();
});
