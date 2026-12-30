import { eq, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { DiscordLinks } from "./links.js";
import type { DayProgress, ProgressKind, Span } from "./rewards.js";
import {
  DAY_MS,
  dayStartOf,
  maxSteps,
  measure,
  PROGRESS_KINDS,
  planFor,
  roomFor,
  settle,
  splitByDay,
} from "./rewards.js";
import {
  activityProgress,
  activityReports,
  transactions,
  users,
} from "./schema.js";

export type ActivityEvent =
  | (Span & { kind: "chat" | "voice"; discordId: string })
  | (Span & {
      kind: "reaction";
      discordId: string;
      messageAuthorDiscordId: string;
    });

export type ActivityReport = {
  reportId: string;
  contentHash: string;
  events: ActivityEvent[];
};

export class ReportConflictError extends Error {
  constructor(reportId: string) {
    super(`report conflict: ${reportId}`);
    this.name = "ReportConflictError";
  }
}

const MEMO: Record<ProgressKind, string> = {
  chat: "チャット",
  voice: "VC",
  reaction_given: "リアクションした",
  reaction_received: "リアクションされた",
};

export const REPORT_RETENTION_MS = 2 * DAY_MS;
const MAX_ATTEMPTS = 3;

type Row = DayProgress & { lastAt: number | null; version: number };
type Pending = { units: number; lastAt: number };

const keyOf = (userId: string, kind: ProgressKind, day: number) =>
  `${userId}:${kind}:${day}`;

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
};

const buildBatch = async (
  db: DrizzleD1Database,
  owners: Map<string, string | null>,
  report: ActivityReport,
  now: number
): Promise<BatchItem<"sqlite">[]> => {
  // 前日の行は日をまたいで届く報告のために残す
  const oldestDay = dayStartOf(now) - DAY_MS;
  const subs = JSON.stringify([
    ...new Set([...owners.values()].filter((sub) => sub !== null)),
  ]);
  const rows = await db
    .select({
      userId: users.id,
      oidcSub: users.oidcSub,
      kind: activityProgress.kind,
      day: activityProgress.day,
      units: activityProgress.units,
      points: activityProgress.points,
      lastAt: activityProgress.lastAt,
      version: activityProgress.version,
    })
    .from(users)
    .leftJoin(
      activityProgress,
      sql`${activityProgress.userId} = ${users.id} AND ${activityProgress.day} >= ${oldestDay}`
    )
    .where(sql`${users.oidcSub} IN (SELECT value FROM json_each(${subs}))`);

  const userOfSub = new Map<string, string>();
  const state = new Map<string, Row>();
  let count = 0;
  let versions = 0;
  for (const row of rows) {
    userOfSub.set(row.oidcSub as string, row.userId);
    if (row.kind !== null && row.day !== null) {
      state.set(keyOf(row.userId, row.kind as ProgressKind, row.day), {
        units: row.units as number,
        points: row.points as number,
        lastAt: row.lastAt,
        version: row.version as number,
      });
      count += 1;
      versions += row.version as number;
    }
  }
  const accountOf = (discordId: string) => {
    const sub = owners.get(discordId);
    return sub ? userOfSub.get(sub) : undefined;
  };

  const spansOf = new Map<number, Map<string, Span[]>>();
  const reactionsOf = new Map<
    number,
    Map<string, { at: number; to: string | undefined }[]>
  >();
  for (const event of report.events) {
    const userId = accountOf(event.discordId);
    if (userId === undefined) {
      continue;
    }
    if (event.kind === "reaction") {
      // 書いた人に口座がなければ、した側にだけ数える
      const to = accountOf(event.messageAuthorDiscordId);
      if (event.discordId === event.messageAuthorDiscordId || to === userId) {
        continue;
      }
      const day = dayStartOf(event.start);
      const byUser = reactionsOf.get(day) ?? new Map();
      reactionsOf.set(day, byUser);
      push(byUser, userId, { at: event.start, to });
      continue;
    }
    for (const [day, parts] of splitByDay([event])) {
      const byKey = spansOf.get(day) ?? new Map();
      spansOf.set(day, byKey);
      for (const part of parts) {
        push(byKey, `${userId}:${event.kind}`, part);
      }
    }
  }

  const lastAtOf = (userId: string, kind: ProgressKind, day: number) =>
    state.get(keyOf(userId, kind, day))?.lastAt ??
    state.get(keyOf(userId, kind, day - DAY_MS))?.lastAt ??
    undefined;

  const changed = new Set<string>();
  const grants: (string | number)[][] = [];
  const days = [...new Set([...spansOf.keys(), ...reactionsOf.keys()])]
    .filter((day) => day >= oldestDay)
    .sort((a, b) => a - b);
  for (const day of days) {
    const pending = new Map<string, Partial<Record<ProgressKind, Pending>>>();
    const add = (
      userId: string,
      kind: ProgressKind,
      units: number,
      lastAt: number
    ) => {
      const byKind = pending.get(userId) ?? {};
      pending.set(userId, byKind);
      const current = byKind[kind];
      byKind[kind] = {
        units: (current?.units ?? 0) + units,
        lastAt: Math.max(current?.lastAt ?? lastAt, lastAt),
      };
    };

    for (const [key, spans] of spansOf.get(day) ?? []) {
      const [userId, kind] = key.split(":") as [string, "chat" | "voice"];
      const result = measure(
        planFor(userId).rules[kind].measure,
        spans,
        lastAtOf(userId, kind, day)
      );
      if (result.units > 0 && result.lastAt !== undefined) {
        add(userId, kind, result.units, result.lastAt);
      }
    }

    for (const [userId, reactions] of reactionsOf.get(day) ?? []) {
      const how = planFor(userId).rules.reaction_given.measure;
      const cooldownMs = how.type === "count" ? how.cooldownMs : 0;
      let last = lastAtOf(userId, "reaction_given", day);
      for (const { at, to } of reactions.sort((a, b) => a.at - b.at)) {
        if (last !== undefined && at < last + cooldownMs) {
          continue;
        }
        last = at;
        add(userId, "reaction_given", 1, at);
        if (to !== undefined) {
          add(to, "reaction_received", 1, at);
        }
      }
    }

    for (const [userId, byKind] of pending) {
      const plan = planFor(userId);
      for (const kind of PROGRESS_KINDS) {
        const counted = byKind[kind];
        if (counted === undefined) {
          continue;
        }
        const key = keyOf(userId, kind, day);
        const rule = plan.rules[kind];
        const row = state.get(key) ?? {
          units: 0,
          points: 0,
          lastAt: null,
          version: 0,
        };
        const room = roomFor(
          plan,
          kind,
          (k) => state.get(keyOf(userId, k, day))?.points ?? 0
        );
        // リアクションした側は上限に達してもクールタイムを進める
        if (
          kind !== "reaction_given" &&
          (room <= 0 ||
            Math.floor(row.units / rule.unitsPerStep) >= maxSteps(rule))
        ) {
          continue;
        }
        const next = settle(row, counted.units, rule, room);
        state.set(key, {
          units: next.units,
          points: next.points,
          lastAt: counted.lastAt,
          version: row.version + 1,
        });
        changed.add(key);
        if (next.granted > 0) {
          // 付与前のポイントをキーに含め、二重付与を一意制約で防ぐ
          grants.push([
            crypto.randomUUID(),
            `activity:${kind}:${userId}:${day}:${row.points}`,
            userId,
            next.granted,
            MEMO[kind],
            Math.floor(now / 1000),
          ]);
        }
      }
    }
  }

  const progress = [...changed].map((key) => {
    const [userId, kind, day] = key.split(":");
    const { units, points, lastAt } = state.get(key) as Row;
    return [userId, kind, Number(day), units, points, lastAt];
  });
  const statements: BatchItem<"sqlite">[] = [];
  if (progress.length > 0) {
    statements.push(
      db
        .insert(activityProgress)
        .select(
          sql`SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, value ->> 5, 1 FROM json_each(${JSON.stringify(progress)}) WHERE true`
        )
        .onConflictDoUpdate({
          target: [
            activityProgress.userId,
            activityProgress.kind,
            activityProgress.day,
          ],
          set: {
            units: sql`excluded.units`,
            points: sql`excluded.points`,
            lastAt: sql`excluded.last_at`,
            version: sql`${activityProgress.version} + 1`,
          },
        })
    );
  }
  if (grants.length > 0) {
    statements.push(
      db
        .insert(transactions)
        .select(
          sql`SELECT value ->> 0, value ->> 1, NULL, value ->> 2, value ->> 3, value ->> 4, value ->> 5 FROM json_each(${JSON.stringify(grants)})`
        )
    );
  }

  // 読んだ後に集計が変わっていたら NULL になり、batch 全体が失敗する
  const userIds = JSON.stringify([...new Set(userOfSub.values())]);
  return [
    db.insert(activityReports).values({
      id: report.reportId,
      contentHash: report.contentHash,
      receivedAt: sql`CASE WHEN (SELECT count(*) || ':' || coalesce(sum(${activityProgress.version}), 0) FROM ${activityProgress} WHERE ${activityProgress.userId} IN (SELECT value FROM json_each(${userIds})) AND ${activityProgress.day} >= ${oldestDay}) = ${`${count}:${versions}`} THEN ${now} END`,
    }),
    db
      .delete(activityReports)
      .where(lt(activityReports.receivedAt, now - REPORT_RETENTION_MS)),
    db.delete(activityProgress).where(lt(activityProgress.day, oldestDay)),
    ...statements,
  ];
};

export const recordActivity = async (
  db: DrizzleD1Database,
  links: DiscordLinks,
  report: ActivityReport,
  clock: () => number
): Promise<"applied" | "duplicate"> => {
  let owners: Map<string, string | null> | undefined;
  for (let attempt = 1; ; attempt += 1) {
    const existing = await db
      .select({ contentHash: activityReports.contentHash })
      .from(activityReports)
      .where(eq(activityReports.id, report.reportId))
      .get();
    if (existing) {
      if (existing.contentHash !== report.contentHash) {
        throw new ReportConflictError(report.reportId);
      }
      return "duplicate";
    }
    if (owners === undefined) {
      const discordIds = [
        ...new Set(
          report.events.flatMap((event) =>
            event.kind === "reaction"
              ? [event.discordId, event.messageAuthorDiscordId]
              : [event.discordId]
          )
        ),
      ];
      owners = discordIds.length > 0 ? await links(discordIds) : new Map();
    }
    const [first, ...rest] = await buildBatch(db, owners, report, clock());
    try {
      await db.batch([first as BatchItem<"sqlite">, ...rest]);
      return "applied";
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) {
        throw error;
      }
    }
  }
};
