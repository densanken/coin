import { eq, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/d1";
import { balances, transactions, users } from "./schema.js";

type Database = ReturnType<typeof drizzle>;

export const findBalanceMismatches = (db: Database) => {
  const received = db
    .select({
      userId: sql<string>`${transactions.toUserId}`.as("received_user_id"),
      total: sql<number>`SUM(${transactions.amount})`.as("received_total"),
    })
    .from(transactions)
    .groupBy(transactions.toUserId)
    .as("received");
  const sent = db
    .select({
      userId: sql<string>`${transactions.fromUserId}`.as("sent_user_id"),
      total: sql<number>`SUM(${transactions.amount})`.as("sent_total"),
    })
    .from(transactions)
    .groupBy(transactions.fromUserId)
    .as("sent");
  const stored = sql<number>`COALESCE(${balances.balance}, 0)`;
  const computed = sql<number>`COALESCE(${received.total}, 0) - COALESCE(${sent.total}, 0)`;
  return db
    .select({ userId: users.id, stored, computed })
    .from(users)
    .leftJoin(balances, eq(balances.userId, users.id))
    .leftJoin(received, eq(received.userId, users.id))
    .leftJoin(sent, eq(sent.userId, users.id))
    .where(sql`${stored} <> ${computed}`);
};
