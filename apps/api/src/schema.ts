import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

// oidc_sub が NULL の口座は、ログイン前の活動を貯める仮の口座のために空けてある
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  oidcSub: text("oidc_sub").unique(),
});

export const discordAccounts = sqliteTable(
  "discord_accounts",
  {
    discordId: text("discord_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
  },
  (table) => [index("discord_accounts_user_id_idx").on(table.userId)]
);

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
export const balances = sqliteTable(
  "balances",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id),
    balance: integer("balance").notNull(),
  },
  (table) => [check("balances_balance_check", sql`${table.balance} >= 0`)]
);

// WITHOUT ROWID は migrations/0002_activity.sql を手で直している
export const activityProgress = sqliteTable(
  "activity_progress",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").notNull(),
    // 日本時間 0 時（ミリ秒）
    windowStart: integer("window_start").notNull(),
    // チャットは件数、VC はミリ秒
    units: integer("units").notNull(),
    points: integer("points").notNull(),
    // ミリ秒
    lastAt: integer("last_at").notNull(),
    lastReportId: text("last_report_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.kind] })]
);
