import { and, eq, gte, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/d1";
import { balances, transactions } from "./schema.js";

type Database = ReturnType<typeof drizzle>;

export type Recorded = {
  status: "applied" | "duplicate";
  transactionId: string;
};
type Result = Recorded | { status: "insufficient_balance" };

export class IdempotencyKeyConflictError extends Error {
  constructor(idempotencyKey: string) {
    super(`idempotency key conflict: ${idempotencyKey}`);
    this.name = "IdempotencyKeyConflictError";
  }
}

// 時刻はやり直しのたびに変わりうるので比べない
const isRecorded = async (
  db: Database,
  idempotencyKey: string,
  expected: {
    fromUserId: string | null;
    toUserId: string | null;
    amount: number;
    memo?: string;
  }
): Promise<string | undefined> => {
  const existing = await db
    .select({
      id: transactions.id,
      fromUserId: transactions.fromUserId,
      toUserId: transactions.toUserId,
      amount: transactions.amount,
      memo: transactions.memo,
    })
    .from(transactions)
    .where(eq(transactions.idempotencyKey, idempotencyKey))
    .get();
  if (!existing) {
    return undefined;
  }
  if (
    existing.fromUserId !== expected.fromUserId ||
    existing.toUserId !== expected.toUserId ||
    existing.amount !== expected.amount ||
    existing.memo !== (expected.memo ?? null)
  ) {
    throw new IdempotencyKeyConflictError(idempotencyKey);
  }
  return existing.id;
};

export const getBalance = async (
  db: Database,
  userId: string
): Promise<number> => {
  const row = await db
    .select({ balance: balances.balance })
    .from(balances)
    .where(eq(balances.userId, userId))
    .get();
  return row?.balance ?? 0;
};

export const grant = async (
  db: Database,
  input: {
    toUserId: string;
    amount: number;
    idempotencyKey: string;
    createdAt: number;
    memo?: string;
  }
): Promise<Recorded> => {
  const inserted = await db
    .insert(transactions)
    .values({ id: crypto.randomUUID(), ...input })
    .onConflictDoNothing({ target: transactions.idempotencyKey })
    .returning({ id: transactions.id });
  if (inserted[0]) {
    return { status: "applied", transactionId: inserted[0].id };
  }
  const transactionId = await isRecorded(db, input.idempotencyKey, {
    ...input,
    fromUserId: null,
  });
  if (transactionId === undefined) {
    throw new Error("transaction was not recorded");
  }
  return { status: "duplicate", transactionId };
};

type SpendInput = {
  fromUserId: string;
  amount: number;
  idempotencyKey: string;
  createdAt: number;
  memo?: string;
};

const spend = async (
  db: Database,
  input: SpendInput & { toUserId: string | null }
): Promise<Result> => {
  const { fromUserId, toUserId, amount, idempotencyKey, createdAt, memo } =
    input;
  // 同時に送金されても残高がマイナスにならないよう、残高の確認と書き込みを 1 文で行う
  const inserted = await db
    .insert(transactions)
    .select(
      db
        .select({
          id: sql`${crypto.randomUUID()}`.as("id"),
          idempotencyKey: sql`${idempotencyKey}`.as("idempotency_key"),
          fromUserId: balances.userId,
          toUserId: sql`${toUserId}`.as("to_user_id"),
          amount: sql`${amount}`.as("amount"),
          memo: sql`${memo ?? null}`.as("memo"),
          createdAt: sql`${createdAt}`.as("created_at"),
        })
        .from(balances)
        .where(
          and(eq(balances.userId, fromUserId), gte(balances.balance, amount))
        )
    )
    .onConflictDoNothing({ target: transactions.idempotencyKey })
    .returning({ id: transactions.id });
  if (inserted[0]) {
    return { status: "applied", transactionId: inserted[0].id };
  }
  const transactionId = await isRecorded(db, idempotencyKey, input);
  return transactionId === undefined
    ? { status: "insufficient_balance" }
    : { status: "duplicate", transactionId };
};

export const transfer = (
  db: Database,
  input: SpendInput & { toUserId: string }
): Promise<Result> => spend(db, input);

export const consume = (db: Database, input: SpendInput): Promise<Result> =>
  spend(db, { ...input, toUserId: null });
