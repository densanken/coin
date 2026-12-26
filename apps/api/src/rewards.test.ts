import { describe, expect, it } from "vitest";
import type { RewardRule } from "./rewards.js";
import {
  DAY_MS,
  dayStartOf,
  measure,
  planFor,
  settle,
  splitByDay,
} from "./rewards.js";

// 2027-01-15 00:00:00 JST（ミリ秒）
const midnight = Date.UTC(2027, 0, 14, 15);
const minute = 60 * 1000;
const plan = planFor("user");

describe("dayStartOf", () => {
  it("日本時間の 0 時で区切る", () => {
    expect(dayStartOf(midnight)).toBe(midnight);
    expect(dayStartOf(midnight + DAY_MS - 1)).toBe(midnight);
    expect(dayStartOf(midnight - 1)).toBe(midnight - DAY_MS);
  });
});

describe("splitByDay", () => {
  it("日をまたぐ時間帯は日ごとに分け、古い順に並べる", () => {
    expect(
      splitByDay([
        { start: midnight + minute, end: midnight + minute },
        { start: midnight - 2 * minute, end: midnight + 3 * minute },
      ])
    ).toEqual([
      [midnight - DAY_MS, [{ start: midnight - 2 * minute, end: midnight }]],
      [
        midnight,
        [
          { start: midnight + minute, end: midnight + minute },
          { start: midnight, end: midnight + 3 * minute },
        ],
      ],
    ]);
  });
});

describe("チャット", () => {
  const rule = plan.rules.chat;
  const empty = { units: 0, points: 0 };

  it("1〜20 件目は 5 ポイント、21〜70 件目は 1 ポイント", () => {
    expect(settle(empty, 20, rule, 300)).toMatchObject({
      granted: 100,
      units: 20,
    });
    expect(settle(empty, 22, rule, 300).granted).toBe(102);
    expect(settle(empty, 70, rule, 300).granted).toBe(150);
  });

  it("71 件目からはポイントにしない", () => {
    expect(settle({ units: 70, points: 150 }, 5, rule, 300)).toMatchObject({
      granted: 0,
      points: 150,
    });
  });

  it("段をまたいでも続きから数える", () => {
    const first = settle(empty, 18, rule, 300);
    expect(settle(first, 4, rule, 300)).toMatchObject({
      granted: 12,
      points: 102,
    });
  });
});

describe("VC", () => {
  const rule = plan.rules.voice;

  it("1 分で 1 ポイント、端数は次に持ち越す", () => {
    const first = settle({ units: 0, points: 0 }, 90 * 1000, rule, 300);
    expect(first).toMatchObject({ granted: 1, units: 90 * 1000 });
    expect(settle(first, 30 * 1000, rule, 300).granted).toBe(1);
  });

  it("150 ポイントまで", () => {
    expect(
      settle({ units: 0, points: 0 }, 200 * minute, rule, 300).granted
    ).toBe(150);
  });
});

it("1 日の上限までの残りより多くは付与しない", () => {
  expect(
    settle({ units: 0, points: 0 }, 70, plan.rules.chat, 10)
  ).toMatchObject({ granted: 10, points: 10 });
  expect(plan.dailyCap).toBe(300);
});

it("規則を変えれば効率と上限も変わる", () => {
  const rule: RewardRule = {
    measure: { type: "duration" },
    unitsPerStep: 30 * 1000,
    tiers: [
      { upTo: 10, points: 3 },
      { upTo: 20, points: 2 },
    ],
  };
  expect(settle({ units: 0, points: 0 }, 15 * minute, rule, 300)).toMatchObject(
    { granted: 50 }
  );
});

describe("measure", () => {
  const cooldown = { type: "count", cooldownMs: 60 } as const;
  const at = (...times: number[]) => times.map((t) => ({ start: t, end: t }));

  it("件数は前に数えたものからクールタイムがたつまで数えない", () => {
    expect(measure(cooldown, at(0, 30, 59, 60, 100, 130), undefined)).toEqual({
      units: 3,
      lastAt: 130,
    });
  });

  it("件数は順番がばらばらでも時刻の順に数える", () => {
    expect(measure(cooldown, at(60, 0, 30), undefined)).toEqual({
      units: 2,
      lastAt: 60,
    });
  });

  it("件数は前の報告で数えた時刻からもクールタイムをかける", () => {
    expect(measure(cooldown, at(20, 80), 0)).toEqual({
      units: 1,
      lastAt: 80,
    });
  });

  it("時間は重なった部分を 1 回だけ数える", () => {
    expect(
      measure(
        { type: "duration" },
        [
          { start: 50, end: 120 },
          { start: 0, end: 100 },
          { start: 200, end: 300 },
          { start: 210, end: 220 },
        ],
        undefined
      )
    ).toEqual({ units: 220, lastAt: 300 });
  });

  it("時間は数え終わった時刻より前を数えない", () => {
    expect(
      measure(
        { type: "duration" },
        [
          { start: 0, end: 100 },
          { start: 150, end: 200 },
        ],
        80
      )
    ).toEqual({ units: 70, lastAt: 200 });
  });

  it("何もなければ 0", () => {
    expect(measure({ type: "duration" }, [], 10)).toEqual({
      units: 0,
      lastAt: 10,
    });
  });
});
