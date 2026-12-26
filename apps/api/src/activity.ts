import { eq, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { ActivityKind, DayProgress, Span } from "./rewards.js";
import {
  ACTIVITY_KINDS,
  DAY_MS,
  dayStartOf,
  maxSteps,
  measure,
  planFor,
  settle,
  splitByDay,
} from "./rewards.js";
import { activityProgress, discordAccounts, transactions } from "./schema.js";

export type ActivityEvent = Span & { discordId: string; kind: ActivityKind };

const MEMO: Record<ActivityKind, string> = {
  chat: "チャット",
  voice: "VC",
};

type Stored = DayProgress & {
  windowStart: number;
  lastAt: number;
  lastReportId: string;
};

export const recordActivity = async (
  db: DrizzleD1Database,
  input: { reportId: string; events: ActivityEvent[] },
  now: number
): Promise<void> => {
  // D1 はパラメータが 100 個まで
  const discordIds = JSON.stringify([
    ...new Set(input.events.map((e) => e.discordId)),
  ]);
  const rows = await db
    .select({
      discordId: discordAccounts.discordId,
      userId: discordAccounts.userId,
      kind: activityProgress.kind,
      windowStart: activityProgress.windowStart,
      units: activityProgress.units,
      points: activityProgress.points,
      lastAt: activityProgress.lastAt,
      lastReportId: activityProgress.lastReportId,
    })
    .from(discordAccounts)
    .leftJoin(
      activityProgress,
      eq(activityProgress.userId, discordAccounts.userId)
    )
    .where(
      sql`${discordAccounts.discordId} IN (SELECT value FROM json_each(${discordIds}))`
    );

  const userIdOf = new Map<string, string>();
  const storedOf = new Map<string, Partial<Record<ActivityKind, Stored>>>();
  for (const row of rows) {
    userIdOf.set(row.discordId, row.userId);
    const stored = storedOf.get(row.userId) ?? {};
    storedOf.set(row.userId, stored);
    if (row.kind !== null) {
      stored[row.kind as ActivityKind] = row as Stored;
    }
  }

  const spansOf = new Map<string, Partial<Record<ActivityKind, Span[]>>>();
  for (const { discordId, kind, start, end } of input.events) {
    const userId = userIdOf.get(discordId);
    if (userId === undefined) {
      continue;
    }
    const spans = spansOf.get(userId) ?? {};
    spansOf.set(userId, spans);
    const list = spans[kind];
    if (list) {
      list.push({ start, end });
    } else {
      spans[kind] = [{ start, end }];
    }
  }

  // 前日の行は日をまたいで届く報告のために残す
  const oldestDay = dayStartOf(now) - DAY_MS;
  const statements: BatchItem<"sqlite">[] = [];
  for (const [userId, spansByKind] of spansOf) {
    const plan = planFor(userId);
    const stored = storedOf.get(userId) ?? {};
    const state: Partial<Record<ActivityKind, Stored>> = { ...stored };
    const days = new Map<number, Partial<Record<ActivityKind, Span[]>>>();
    for (const kind of ACTIVITY_KINDS) {
      if (stored[kind]?.lastReportId === input.reportId) {
        continue;
      }
      for (const [day, spans] of splitByDay(spansByKind[kind] ?? [])) {
        const byKind = days.get(day) ?? {};
        days.set(day, byKind);
        byKind[kind] = spans;
      }
    }

    for (const day of [...days.keys()].sort((a, b) => a - b)) {
      if (day < oldestDay) {
        continue;
      }
      let dayTotal = 0;
      for (const kind of ACTIVITY_KINDS) {
        dayTotal += state[kind]?.windowStart === day ? state[kind].points : 0;
      }
      for (const kind of ACTIVITY_KINDS) {
        const spans = days.get(day)?.[kind];
        const previous = state[kind];
        if (spans === undefined || (previous && previous.windowStart > day)) {
          continue;
        }
        const rule = plan.rules[kind];
        const today =
          previous?.windowStart === day ? previous : { units: 0, points: 0 };
        if (
          dayTotal >= plan.dailyCap ||
          Math.floor(today.units / rule.unitsPerStep) >= maxSteps(rule)
        ) {
          continue;
        }
        const { units, lastAt } = measure(
          rule.measure,
          spans,
          previous?.lastAt
        );
        if (units === 0 || lastAt === undefined) {
          continue;
        }
        const next = settle(today, units, rule, plan.dailyCap - dayTotal);
        dayTotal += next.granted;
        state[kind] = {
          windowStart: day,
          units: next.units,
          points: next.points,
          lastAt,
          lastReportId: input.reportId,
        };
        if (next.granted > 0) {
          // 付与前のポイントをキーに含め、二重付与を一意制約で防ぐ
          statements.push(
            db.insert(transactions).values({
              id: crypto.randomUUID(),
              idempotencyKey: `activity:${kind}:${userId}:${day}:${today.points}`,
              toUserId: userId,
              amount: next.granted,
              memo: MEMO[kind],
              createdAt: Math.floor(now / 1000),
            })
          );
        }
      }
    }

    for (const kind of ACTIVITY_KINDS) {
      const values = state[kind];
      if (values === undefined || values === stored[kind]) {
        continue;
      }
      statements.push(
        db
          .insert(activityProgress)
          .values({ userId, kind, ...values })
          .onConflictDoUpdate({
            target: [activityProgress.userId, activityProgress.kind],
            set: values,
            // 同時に届いた同じ報告を弾く
            setWhere: sql`${activityProgress.lastReportId} <> ${input.reportId}`,
          })
      );
    }
  }
  if (statements.length === 0) {
    return;
  }
  await db.batch([
    db
      .delete(activityProgress)
      .where(lt(activityProgress.windowStart, oldestDay)),
    ...statements,
  ]);
};
