import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { DiscordLinks } from "./links.js";
import type { DayProgress, ProgressKind, RewardRule, Span } from "./rewards.js";
import {
  DAY_MS,
  dayStartOf,
  maxSteps,
  measure,
  planFor,
  REACTION_REVOKE_MS,
  roomFor,
  settle,
  splitByDay,
} from "./rewards.js";
import {
  activityProgress,
  activityReports,
  reactionGrants,
  transactions,
  users,
} from "./schema.js";

type ReactionTarget = { messageId: string; emoji: string };

export type ActivityEvent =
  | (Span & { kind: "chat" | "voice"; discordId: string })
  | (Span &
      ReactionTarget & {
        kind: "reaction";
        discordId: string;
        messageAuthorDiscordId: string;
      })
  | (Span & ReactionTarget & { kind: "reaction_remove"; discordId: string });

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
const REVOKE_MEMO = "リアクション取り消し";

export const REPORT_RETENTION_MS = 2 * DAY_MS;
const MAX_ATTEMPTS = 3;

type Row = DayProgress & { lastAt: number | null; version: number };
type Reaction = {
  at: number;
  target: string;
  to: string | undefined;
  removed: boolean;
};
type Grant = {
  userId: string;
  target: string;
  at: number;
  points: number;
  stored: boolean;
};

// kind に ":" を含むので区切りは "|"
const keyOf = (userId: string, kind: string, day: number) =>
  `${userId}|${kind}|${day}`;
// 受けた側の行に、した人ごとの件数を持つ
const pairKind = (giverId: string) => `reaction_from:${giverId}`;
const targetOf = (event: ReactionTarget) => `${event.messageId}:${event.emoji}`;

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
  const ofSubs = sql`${users.oidcSub} IN (SELECT value FROM json_each(${subs}))`;
  const [rows, grantRows] = await db.batch([
    db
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
      .where(ofSubs),
    db
      .select({
        userId: reactionGrants.userId,
        target: reactionGrants.target,
        at: reactionGrants.at,
        points: reactionGrants.points,
      })
      .from(reactionGrants)
      .innerJoin(users, eq(users.id, reactionGrants.userId))
      .where(and(ofSubs, gte(reactionGrants.at, oldestDay))),
  ]);

  const userOfSub = new Map<string, string>();
  const state = new Map<string, Row>();
  let count = 0;
  let versions = 0;
  for (const row of rows) {
    userOfSub.set(row.oidcSub as string, row.userId);
    if (row.kind !== null && row.day !== null) {
      state.set(keyOf(row.userId, row.kind, row.day), {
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

  // 同じリアクションの記録は最後の 1 件だけ使う
  const grantOf = new Map<string, Grant>();
  const dropped: [string, string, number][] = [];
  const drop = (grant: Grant) => {
    grantOf.delete(`${grant.userId}|${grant.target}`);
    if (grant.stored) {
      dropped.push([grant.userId, grant.target, grant.at]);
    }
  };
  for (const row of grantRows.sort((a, b) => a.at - b.at)) {
    const previous = grantOf.get(`${row.userId}|${row.target}`);
    if (previous) {
      drop(previous);
    }
    grantOf.set(`${row.userId}|${row.target}`, { ...row, stored: true });
  }

  const spansOf = new Map<number, Map<string, Span[]>>();
  const reactionsOf = new Map<number, Map<string, Reaction[]>>();
  for (const event of report.events) {
    const userId = accountOf(event.discordId);
    if (userId === undefined) {
      continue;
    }
    if (event.kind === "reaction" || event.kind === "reaction_remove") {
      let to: string | undefined;
      if (event.kind === "reaction") {
        // 書いた人に口座がなければ、した側にだけ数える
        to = accountOf(event.messageAuthorDiscordId);
        if (event.discordId === event.messageAuthorDiscordId || to === userId) {
          continue;
        }
      }
      const day = dayStartOf(event.start);
      const byUser = reactionsOf.get(day) ?? new Map();
      reactionsOf.set(day, byUser);
      push(byUser, userId, {
        at: event.start,
        target: targetOf(event),
        to,
        removed: event.kind === "reaction_remove",
      });
      continue;
    }
    for (const [day, parts] of splitByDay([event])) {
      const byKey = spansOf.get(day) ?? new Map();
      spansOf.set(day, byKey);
      for (const part of parts) {
        push(byKey, `${userId}|${event.kind}`, part);
      }
    }
  }

  const lastAtOf = (userId: string, kind: ProgressKind, day: number) =>
    state.get(keyOf(userId, kind, day))?.lastAt ??
    state.get(keyOf(userId, kind, day - DAY_MS))?.lastAt ??
    undefined;

  const changed = new Set<string>();
  const earned = new Map<string, { before: number; amount: number }>();
  const revokes: (string | number | null)[][] = [];
  const add = (
    userId: string,
    kind: string,
    day: number,
    units: number,
    lastAt: number,
    rule?: RewardRule,
    room = Number.POSITIVE_INFINITY
  ): number => {
    const key = keyOf(userId, kind, day);
    const row = state.get(key) ?? {
      units: 0,
      points: 0,
      lastAt: null,
      version: 0,
    };
    const next = rule
      ? settle(row, units, rule, room)
      : { units: row.units + units, points: row.points, granted: 0 };
    state.set(key, {
      units: next.units,
      points: next.points,
      lastAt,
      version: row.version,
    });
    changed.add(key);
    if (next.granted > 0) {
      const total = earned.get(key) ?? { before: row.points, amount: 0 };
      total.amount += next.granted;
      earned.set(key, total);
    }
    return next.granted;
  };

  const days = [...new Set([...spansOf.keys(), ...reactionsOf.keys()])]
    .filter((day) => day >= oldestDay)
    .sort((a, b) => a - b);
  for (const day of days) {
    for (const [key, spans] of spansOf.get(day) ?? []) {
      const [userId, kind] = key.split("|") as [string, "chat" | "voice"];
      const plan = planFor(userId);
      const rule = plan.rules[kind];
      const counted = measure(rule.measure, spans, lastAtOf(userId, kind, day));
      const row = state.get(keyOf(userId, kind, day));
      const room = roomFor(
        plan,
        kind,
        (k) => state.get(keyOf(userId, k, day))?.points ?? 0
      );
      if (
        counted.units <= 0 ||
        counted.lastAt === undefined ||
        room <= 0 ||
        Math.floor((row?.units ?? 0) / rule.unitsPerStep) >= maxSteps(rule)
      ) {
        continue;
      }
      add(userId, kind, day, counted.units, counted.lastAt, rule, room);
    }

    for (const [userId, reactions] of reactionsOf.get(day) ?? []) {
      const rule = planFor(userId).rules.reaction_given;
      const cooldownMs =
        rule.measure.type === "count" ? rule.measure.cooldownMs : 0;
      let last = lastAtOf(userId, "reaction_given", day);
      reactions.sort(
        (a, b) => a.at - b.at || Number(a.removed) - Number(b.removed)
      );
      for (const { at, target, to, removed } of reactions) {
        const grant = grantOf.get(`${userId}|${target}`);
        if (removed) {
          if (grant && grant.at <= at && at - grant.at <= REACTION_REVOKE_MS) {
            revokes.push([
              crypto.randomUUID(),
              `reaction_revoke:${userId}:${target}:${grant.at}`,
              userId,
              null,
              grant.points,
              REVOKE_MEMO,
              Math.floor(now / 1000),
            ]);
            drop(grant);
          }
          continue;
        }
        // 外したことが届いていない古い記録は取り消しに使わない
        if (grant && grant.at <= at) {
          drop(grant);
        }
        // 上限に達してもクールタイムは進める
        if (last !== undefined && at < last + cooldownMs) {
          continue;
        }
        last = at;
        const points = add(userId, "reaction_given", day, 1, at, rule);
        if (points > 0) {
          grantOf.set(`${userId}|${target}`, {
            userId,
            target,
            at,
            points,
            stored: false,
          });
        }
        if (to === undefined) {
          continue;
        }
        const plan = planFor(to);
        const pair = keyOf(to, pairKind(userId), day);
        if ((state.get(pair)?.units ?? 0) >= plan.receivedPerGiver) {
          continue;
        }
        add(to, pairKind(userId), day, 1, at);
        add(to, "reaction_received", day, 1, at, plan.rules.reaction_received);
      }
    }
  }

  const progress = [...changed].map((key) => {
    const [userId, kind, day] = key.split("|");
    const { units, points, lastAt } = state.get(key) as Row;
    return [userId, kind, Number(day), units, points, lastAt];
  });
  const ledger = [
    ...[...earned].map(([key, { before, amount }]) => {
      const [userId, kind, day] = key.split("|") as [
        string,
        ProgressKind,
        string,
      ];
      return [
        crypto.randomUUID(),
        // 付与前のポイントをキーに含め、二重付与を一意制約で防ぐ
        `activity:${kind}:${userId}:${day}:${before}`,
        null,
        userId,
        amount,
        MEMO[kind],
        Math.floor(now / 1000),
      ];
    }),
    ...revokes,
  ];
  const added = [...grantOf.values()]
    .filter((grant) => !grant.stored)
    .map(({ userId, target, at, points }) => [userId, target, at, points]);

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
  if (ledger.length > 0) {
    statements.push(
      db
        .insert(transactions)
        .select(
          sql`SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, value ->> 5, value ->> 6 FROM json_each(${JSON.stringify(ledger)})`
        )
    );
  }
  if (dropped.length > 0) {
    statements.push(
      db
        .delete(reactionGrants)
        .where(
          sql`(${reactionGrants.userId}, ${reactionGrants.target}, ${reactionGrants.at}) IN (SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(${JSON.stringify(dropped)}))`
        )
    );
  }
  if (added.length > 0) {
    statements.push(
      db
        .insert(reactionGrants)
        .select(
          sql`SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(${JSON.stringify(added)}) WHERE true`
        )
        .onConflictDoNothing()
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
    db.delete(reactionGrants).where(lt(reactionGrants.at, oldestDay)),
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
