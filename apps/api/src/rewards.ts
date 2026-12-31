export const PROGRESS_KINDS = [
  "chat",
  "voice",
  "reaction_given",
  "reaction_received",
] as const;
export type ProgressKind = (typeof PROGRESS_KINDS)[number];

export type Measure =
  | { type: "count"; cooldownMs: number }
  | { type: "duration" };

export type RewardRule = {
  measure: Measure;
  unitsPerStep: number;
  tiers: { upTo: number; points: number }[];
};

export type RewardPlan = {
  rules: Record<ProgressKind, RewardRule>;
  dailyCaps: { kinds: ProgressKind[]; points: number }[];
  // 同じ人からのリアクションを 1 日に何件まで数えるか
  receivedPerGiver: number;
};

const PLAN: RewardPlan = {
  rules: {
    // 1〜20 件目 50pt、21〜70 件目 10pt、それより後は 1pt
    chat: {
      measure: { type: "count", cooldownMs: 60 * 1000 },
      unitsPerStep: 1,
      tiers: [
        { upTo: 20, points: 50 },
        { upTo: 70, points: 10 },
        { upTo: Number.POSITIVE_INFINITY, points: 1 },
      ],
    },
    // 150 分まで 1 分 10pt、それより後は 1 分 1pt
    voice: {
      measure: { type: "duration" },
      unitsPerStep: 60 * 1000,
      tiers: [
        { upTo: 150, points: 10 },
        { upTo: Number.POSITIVE_INFINITY, points: 1 },
      ],
    },
    // 1〜5 件目 20pt、6〜25 件目 5pt（200pt まで）
    reaction_given: {
      measure: { type: "count", cooldownMs: 60 * 1000 },
      unitsPerStep: 1,
      tiers: [
        { upTo: 5, points: 20 },
        { upTo: 25, points: 5 },
      ],
    },
    // 10pt、上限なし（同じ人からは receivedPerGiver 件まで）
    reaction_received: {
      measure: { type: "count", cooldownMs: 0 },
      unitsPerStep: 1,
      tiers: [{ upTo: Number.POSITIVE_INFINITY, points: 10 }],
    },
  },
  dailyCaps: [],
  receivedPerGiver: 5,
};

export const REACTION_REVOKE_MS = 120 * 60 * 1000;

export const SIGNUP_BONUS = 1000;

export const planFor = (_userId: string): RewardPlan => PLAN;

export const roomFor = (
  plan: RewardPlan,
  kind: ProgressKind,
  pointsOf: (kind: ProgressKind) => number
): number => {
  let room = Number.POSITIVE_INFINITY;
  for (const cap of plan.dailyCaps) {
    if (cap.kinds.includes(kind)) {
      const used = cap.kinds.reduce((sum, k) => sum + pointsOf(k), 0);
      room = Math.min(room, cap.points - used);
    }
  }
  return room;
};

// ミリ秒
export type Span = { start: number; end: number };

const UTC_OFFSET_MS = 9 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const dayStartOf = (at: number): number =>
  Math.floor((at + UTC_OFFSET_MS) / DAY_MS) * DAY_MS - UTC_OFFSET_MS;

export const splitByDay = (spans: Span[]): [number, Span[]][] => {
  const days = new Map<number, Span[]>();
  for (const span of spans) {
    let { start } = span;
    do {
      const day = dayStartOf(start);
      const end = Math.min(span.end, day + DAY_MS);
      const list = days.get(day);
      if (list) {
        list.push({ start, end });
      } else {
        days.set(day, [{ start, end }]);
      }
      start = end;
    } while (start < span.end);
  }
  return [...days].sort(([a], [b]) => a - b);
};

export const measure = (
  how: Measure,
  spans: Span[],
  lastAt: number | undefined
): { units: number; lastAt: number | undefined } => {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let units = 0;
  let last = lastAt;
  for (const { start, end } of sorted) {
    if (how.type === "count") {
      if (last === undefined || start >= last + how.cooldownMs) {
        units += 1;
        last = start;
      }
    } else {
      const from = Math.max(start, last ?? start);
      if (end > from) {
        units += end - from;
        last = end;
      }
    }
  }
  return { units, lastAt: last };
};

export const maxSteps = (rule: RewardRule): number =>
  rule.tiers.at(-1)?.upTo ?? 0;

const pointsBetween = (rule: RewardRule, from: number, to: number): number => {
  let points = 0;
  let lower = 0;
  for (const tier of rule.tiers) {
    const steps = Math.min(to, tier.upTo) - Math.max(from, lower);
    if (steps > 0) {
      points += steps * tier.points;
    }
    lower = tier.upTo;
  }
  return points;
};

export type DayProgress = { units: number; points: number };

export const settle = (
  today: DayProgress,
  units: number,
  rule: RewardRule,
  room: number
): DayProgress & { granted: number } => {
  const total = today.units + units;
  const earned = pointsBetween(
    rule,
    Math.floor(today.units / rule.unitsPerStep),
    Math.floor(total / rule.unitsPerStep)
  );
  const granted = Math.max(0, Math.min(earned, room));
  return { units: total, points: today.points + granted, granted };
};
