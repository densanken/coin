import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { syncAccount } from "./accounts.js";
import type { ActivityEvent } from "./activity.js";
import { recordActivity } from "./activity.js";
import { app } from "./index.js";
import { getBalance } from "./ledger.js";
import { activityProgress, transactions } from "./schema.js";

const db = drizzle(env.DB);
// 2027-01-15 12:00:00 JST（ミリ秒）
const start = Date.UTC(2027, 0, 15, 3);
const minute = 60 * 1000;
const day = 24 * 60 * minute;
// 2027-01-15 00:00:00 JST
const midnight = start - 12 * 60 * minute;

// DB はテスト間で共有される
const discordId = () =>
  String(100_000_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e15)));
const account = async (...discordIds: string[]) =>
  syncAccount(db, { oidcSub: crypto.randomUUID(), discordIds });
const progressOf = (userId: string) =>
  db.select().from(activityProgress).where(eq(activityProgress.userId, userId));
const report = (events: ActivityEvent[]) => ({
  reportId: crypto.randomUUID(),
  events,
});
const chats = (
  id: string,
  at: number,
  count: number,
  every = minute
): ActivityEvent[] =>
  Array.from({ length: count }, (_, i) => ({
    discordId: id,
    kind: "chat",
    start: at + i * every,
    end: at + i * every,
  }));
const voice = (id: string, from: number, to: number): ActivityEvent => ({
  discordId: id,
  kind: "voice",
  start: from,
  end: to,
});

describe("recordActivity", () => {
  it("チャットと VC をポイントにして付与する", async () => {
    const id = discordId();
    const userId = await account(id);

    await recordActivity(
      db,
      report([...chats(id, start, 3), voice(id, start, start + 13 * minute)]),
      start + 15 * minute
    );

    expect(await getBalance(db, userId)).toBe(15 + 13);
    expect(
      (
        await db
          .select({ amount: transactions.amount, memo: transactions.memo })
          .from(transactions)
          .where(eq(transactions.toUserId, userId))
      ).sort((a, b) => a.amount - b.amount)
    ).toEqual([
      { amount: 13, memo: "VC" },
      { amount: 15, memo: "チャット" },
    ]);
  });

  it("チャットは 1〜20 件目が 5 ポイント、21〜70 件目が 1 ポイント、それより後は 0", async () => {
    const id = discordId();
    const userId = await account(id);

    await recordActivity(db, report(chats(id, start, 18)), start + 20 * minute);
    expect(await getBalance(db, userId)).toBe(90);
    await recordActivity(
      db,
      report(chats(id, start + 18 * minute, 4)),
      start + 25 * minute
    );
    expect(await getBalance(db, userId)).toBe(102);
    await recordActivity(
      db,
      report(chats(id, start + 22 * minute, 60)),
      start + 90 * minute
    );
    expect(await getBalance(db, userId)).toBe(150);
  });

  it("前に数えたチャットから 60 秒たつまでのチャットは数えない", async () => {
    const id = discordId();
    const userId = await account(id);

    await recordActivity(
      db,
      report(chats(id, start, 10, 20 * 1000)),
      start + 5 * minute
    );
    await recordActivity(
      db,
      report(chats(id, start + 3 * minute + 30 * 1000, 1)),
      start + 10 * minute
    );

    expect(await getBalance(db, userId)).toBe(4 * 5);
  });

  it("VC は 1 分で 1 ポイント、1 日 150 ポイントまで", async () => {
    const id = discordId();
    const userId = await account(id);

    await recordActivity(
      db,
      report([voice(id, start, start + 90 * 1000)]),
      start + 5 * minute
    );
    expect(await getBalance(db, userId)).toBe(1);
    await recordActivity(
      db,
      report([voice(id, start + 90 * 1000, start + 200 * minute)]),
      start + 205 * minute
    );
    expect(await getBalance(db, userId)).toBe(150);
  });

  it("チャットと VC を合わせて 1 日 300 ポイントまで", async () => {
    const id = discordId();
    const userId = await account(id);

    await recordActivity(
      db,
      report([...chats(id, start, 80), voice(id, start, start + 200 * minute)]),
      start + 205 * minute
    );

    expect(await getBalance(db, userId)).toBe(300);
  });

  it("日が変われば数え直す。日をまたぐ VC はそれぞれの日に分けて数える", async () => {
    const id = discordId();
    const userId = await account(id);
    const nextDay = midnight + day;

    await recordActivity(
      db,
      report(chats(id, nextDay - 30 * minute, 20)),
      nextDay - 5 * minute
    );
    expect(await getBalance(db, userId)).toBe(100);
    await recordActivity(
      db,
      report([
        ...chats(id, nextDay + minute, 1),
        voice(id, nextDay - 3 * minute, nextDay + 2 * minute),
      ]),
      nextDay + 5 * minute
    );

    expect(await getBalance(db, userId)).toBe(100 + 5 + 3 + 2);
    expect(
      (await progressOf(userId)).map((p) => [p.kind, p.windowStart, p.points])
    ).toEqual(
      expect.arrayContaining([
        ["chat", nextDay, 5],
        ["voice", nextDay, 2],
      ])
    );
  });

  it("前日の活動は日が変わってから届いても数えるが、それより前は数えない", async () => {
    const id = discordId();
    const userId = await account(id);

    await recordActivity(
      db,
      report([
        ...chats(id, start - 2 * day, 1),
        ...chats(id, start - day, 1),
        ...chats(id, start, 1),
      ]),
      start
    );

    expect(await getBalance(db, userId)).toBe(10);
  });

  it("前日より前の集計は消す", async () => {
    const old = discordId();
    const oldUser = await account(old);
    await recordActivity(db, report(chats(old, start, 1)), start);
    const recent = discordId();
    const recentUser = await account(recent);
    await recordActivity(
      db,
      report(chats(recent, start + day, 1)),
      start + day
    );
    expect(await progressOf(oldUser)).toHaveLength(1);

    const id = discordId();
    await account(id);
    await recordActivity(
      db,
      report(chats(id, start + 2 * day, 1)),
      start + 2 * day
    );

    expect(await progressOf(oldUser)).toEqual([]);
    expect(await progressOf(recentUser)).toHaveLength(1);
  });

  it("1 つの口座の複数の Discord ID で同時に VC にいても、時間は 1 回だけ数える", async () => {
    const [a, b] = [discordId(), discordId()];
    const userId = await account(a, b);

    await recordActivity(
      db,
      report([
        voice(a, start, start + 6 * minute),
        voice(b, start + 3 * minute, start + 12 * minute),
      ]),
      start + 15 * minute
    );

    expect(await getBalance(db, userId)).toBe(12);
  });

  it("1 つの口座の複数の Discord ID のチャットにも、まとめてクールタイムをかける", async () => {
    const [a, b] = [discordId(), discordId()];
    const userId = await account(a, b);

    await recordActivity(
      db,
      report([...chats(a, start, 3), ...chats(b, start + 10 * 1000, 3)]),
      start + 5 * minute
    );

    expect(await getBalance(db, userId)).toBe(15);
  });

  it("同じ報告は二度数えない", async () => {
    const id = discordId();
    const userId = await account(id);
    const input = report([
      ...chats(id, start, 2),
      voice(id, start, start + 4 * minute),
    ]);

    await recordActivity(db, input, start + 5 * minute);
    await recordActivity(db, input, start + 10 * minute);

    expect(await getBalance(db, userId)).toBe(10 + 4);
    expect((await progressOf(userId)).map((p) => [p.kind, p.units])).toEqual(
      expect.arrayContaining([
        ["chat", 2],
        ["voice", 4 * minute],
      ])
    );
  });

  it("数え終わった時刻より前の VC の時間は数えない", async () => {
    const id = discordId();
    const userId = await account(id);

    await recordActivity(
      db,
      report([voice(id, start, start + 6 * minute)]),
      start + 6 * minute
    );
    await recordActivity(
      db,
      report([voice(id, start + 3 * minute, start + 9 * minute)]),
      start + 10 * minute
    );

    expect(await getBalance(db, userId)).toBe(9);
  });

  it("もうポイントにならない活動では集計を書き換えない", async () => {
    const id = discordId();
    const userId = await account(id);
    const full = report(chats(id, start, 70));
    await recordActivity(db, full, start + 70 * minute);

    await recordActivity(
      db,
      report(chats(id, start + 80 * minute, 5)),
      start + 90 * minute
    );

    expect(await getBalance(db, userId)).toBe(150);
    expect(await progressOf(userId)).toMatchObject([
      { units: 70, points: 150, lastReportId: full.reportId },
    ]);
  });

  it("口座のない Discord ID の活動は数えない", async () => {
    const id = discordId();

    await recordActivity(db, report(chats(id, start, 5)), start);

    const userId = await account(id);
    expect(await progressOf(userId)).toEqual([]);
  });
});

describe("POST /bot/activity", () => {
  const post = (body: unknown, token = env.BOT_API_TOKEN) =>
    app.request(
      "/bot/activity",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
      env
    );

  it("活動を記録する", async () => {
    const id = discordId();
    const userId = await account(id);

    const response = await post(report(chats(id, start, 1)));

    expect(response.status).toBe(204);
    expect(await getBalance(db, userId)).toBe(5);
  });

  it("トークンが違えば受け付けない", async () => {
    const response = await post(report([]), "wrong-token");

    expect(response.status).toBe(401);
  });

  it("形のおかしい報告は受け付けない", async () => {
    const id = discordId();
    const event = (fields: Record<string, unknown>) => ({
      reportId: crypto.randomUUID(),
      events: [{ discordId: id, kind: "voice", start, end: start, ...fields }],
    });
    for (const body of [
      {},
      { reportId: "", events: [] },
      event({ discordId: "abc" }),
      event({ kind: "reaction" }),
      event({ start: 1.5 }),
      event({ start: -1, end: 0 }),
      event({ end: start - 1 }),
      event({ kind: "chat", end: start + 1 }),
    ]) {
      expect((await post(body)).status).toBe(400);
    }
  });
});
