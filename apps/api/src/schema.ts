import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  oidcSub: text("oidc_sub").unique(),
});

// fromUserId が null は発行（付与）、toUserId が null は消滅（消費）
export const transactions = sqliteTable(
  "transactions",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    fromUserId: text("from_user_id").references(() => users.id),
    toUserId: text("to_user_id").references(() => users.id),
    amount: integer("amount").notNull(),
    memo: text("memo"),
    // UNIX 時間（秒）
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    check(
      "transactions_amount_check",
      sql`typeof(${table.amount}) = 'integer' AND ${table.amount} > 0`
    ),
    check(
      "transactions_users_check",
      sql`(${table.fromUserId} IS NOT NULL OR ${table.toUserId} IS NOT NULL) AND (${table.fromUserId} IS NULL OR ${table.toUserId} IS NULL OR ${table.fromUserId} <> ${table.toUserId})`
    ),
    index("transactions_from_user_id_idx").on(table.fromUserId),
    index("transactions_to_user_id_idx").on(table.toUserId),
  ]
);

// migrations/0001_triggers.sql のトリガーが更新する
export const balances = sqliteTable("balances", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id),
  balance: integer("balance").notNull(),
});

// WITHOUT ROWID は migrations/0003_activity_reports.sql と 0004_reaction_grants.sql を手で直している
export const activityProgress = sqliteTable(
  "activity_progress",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").notNull(),
    // 日本時間 0 時（ミリ秒）
    day: integer("day").notNull(),
    // VC はミリ秒、ほかは件数
    units: integer("units").notNull(),
    points: integer("points").notNull(),
    // ミリ秒
    lastAt: integer("last_at"),
    version: integer("version").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.kind, table.day] }),
    index("activity_progress_day_idx").on(table.day),
  ]
);

export const activityReports = sqliteTable(
  "activity_reports",
  {
    id: text("id").primaryKey(),
    contentHash: text("content_hash").notNull(),
    // ミリ秒
    receivedAt: integer("received_at").notNull(),
  },
  (table) => [index("activity_reports_received_at_idx").on(table.receivedAt)]
);

// 取り消せるように、ポイントが付いたリアクションを残す
export const reactionGrants = sqliteTable(
  "reaction_grants",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    // メッセージ ID と絵文字
    target: text("target").notNull(),
    // ミリ秒
    at: integer("at").notNull(),
    points: integer("points").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.target, table.at] }),
    index("reaction_grants_at_idx").on(table.at),
  ]
);
