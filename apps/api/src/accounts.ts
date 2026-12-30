import { eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { SIGNUP_BONUS } from "./rewards.js";
import { transactions, users } from "./schema.js";

export const SIGNUP_BONUS_MEMO = "登録ボーナス";

// createdAt は UNIX 時間（秒）
export const ensureAccount = async (
  db: DrizzleD1Database,
  oidcSub: string,
  createdAt: number
): Promise<string> => {
  const id = crypto.randomUUID();
  // 口座を作ったときだけボーナスの行が入る
  const [, , found] = await db.batch([
    db
      .insert(users)
      .values({ id, oidcSub })
      .onConflictDoNothing({ target: users.oidcSub }),
    db.insert(transactions).select(
      db
        .select({
          id: sql`${crypto.randomUUID()}`.as("id"),
          idempotencyKey: sql`${`signup_bonus:${id}`}`.as("idempotency_key"),
          fromUserId: sql`NULL`.as("from_user_id"),
          toUserId: users.id,
          amount: sql`${SIGNUP_BONUS}`.as("amount"),
          memo: sql`${SIGNUP_BONUS_MEMO}`.as("memo"),
          createdAt: sql`${createdAt}`.as("created_at"),
        })
        .from(users)
        .where(eq(users.id, id))
    ),
    db.select({ id: users.id }).from(users).where(eq(users.oidcSub, oidcSub)),
  ]);
  const userId = found[0]?.id;
  if (userId === undefined) {
    throw new Error("account was not created");
  }
  return userId;
};
