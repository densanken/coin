import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import type { ActivityEvent, ActivityReport } from "./activity.js";
import { ReportConflictError, recordActivity } from "./activity.js";
import { app } from "./index.js";
import { getBalance, transfer } from "./ledger.js";
import type { DiscordLinks } from "./links.js";
import { DiscordLinksError } from "./links.js";
import {
  activityProgress,
  activityReports,
  reactionGrants,
  transactions,
  users,
} from "./schema.js";

const db = drizzle(env.DB);
// 2027-01-15 12:00:00 JST（ミリ秒）
const start = Date.UTC(2027, 0, 15, 3);
const second = 1000;
const minute = 60 * second;
const day = 24 * 60 * minute;
// 2027-01-15 00:00:00 JST
const midnight = start - 12 * 60 * minute;

// DB はテスト間で共有される
const subOf = new Map<string, string>();
const links: DiscordLinks = async (ids) =>
  new Map(ids.map((id) => [id, subOf.get(id) ?? null]));
const discordId = () =>
  String(100_000_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e15)));
const account = async (...discordIds: string[]) => {
  const id = crypto.randomUUID();
  const oidcSub = crypto.randomUUID();
  await db.insert(users).values({ id, oidcSub });
  for (const discordId of discordIds) {
    subOf.set(discordId, oidcSub);
  }
  return id;
};
const progressOf = (userId: string) =>
  db.select().from(activityProgress).where(eq(activityProgress.userId, userId));
const report = (events: ActivityEvent[]): ActivityReport => ({
  reportId: crypto.randomUUID(),
  contentHash: crypto.randomUUID(),
  events,
});
const record = (input: ActivityReport, now: number, using = links) =>
  recordActivity(db, using, input, () => now);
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
const reactions = (
  from: string,
  to: string,
  at: number,
  count: number,
  every = minute
): (ActivityEvent & { kind: "reaction" })[] =>
  Array.from({ length: count }, (_, i) => ({
    discordId: from,
    messageAuthorDiscordId: to,
    messageId: discordId(),
    emoji: "👍",
    kind: "reaction",
    start: at + i * every,
    end: at + i * every,
  }));
const reaction = (from: string, to: string, at: number) =>
  reactions(from, to, at, 1)[0] as ActivityEvent & { kind: "reaction" };
const removal = (
  of: { discordId: string; messageId: string; emoji: string },
  at: number
): ActivityEvent => ({
  discordId: of.discordId,
  messageId: of.messageId,
  emoji: of.emoji,
  kind: "reaction_remove",
  start: at,
  end: at,
});

describe("recordActivity", () => {
  it("チャットと VC をポイントにして付与する", async () => {
    const id = discordId();
    const userId = await account(id);

    expect(
      await record(
        report([...chats(id, start, 3), voice(id, start, start + 13 * minute)]),
        start + 15 * minute
      )
    ).toBe("applied");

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

    await record(report(chats(id, start, 18)), start + 20 * minute);
    expect(await getBalance(db, userId)).toBe(90);
    await record(
      report(chats(id, start + 18 * minute, 4)),
      start + 25 * minute
    );
    expect(await getBalance(db, userId)).toBe(102);
    await record(
      report(chats(id, start + 22 * minute, 60)),
      start + 90 * minute
    );
    expect(await getBalance(db, userId)).toBe(150);
  });

  it("前に数えたチャットから 60 秒たつまでのチャットは数えない", async () => {
    const id = discordId();
    const userId = await account(id);

    await record(report(chats(id, start, 10, 20 * second)), start + 5 * minute);
    await record(
      report(chats(id, start + 3 * minute + 30 * second, 1)),
      start + 10 * minute
    );

    expect(await getBalance(db, userId)).toBe(4 * 5);
  });

  it("VC は 1 分で 1 ポイント、1 日 150 ポイントまで", async () => {
    const id = discordId();
    const userId = await account(id);

    await record(
      report([voice(id, start, start + 90 * second)]),
      start + 5 * minute
    );
    expect(await getBalance(db, userId)).toBe(1);
    await record(
      report([voice(id, start + 90 * second, start + 200 * minute)]),
      start + 205 * minute
    );
    expect(await getBalance(db, userId)).toBe(150);
  });

  it("チャットと VC を合わせて 1 日 300 ポイントまで", async () => {
    const id = discordId();
    const userId = await account(id);

    await record(
      report([...chats(id, start, 80), voice(id, start, start + 200 * minute)]),
      start + 205 * minute
    );

    expect(await getBalance(db, userId)).toBe(300);
  });

  it("日が変われば数え直す。日をまたぐ VC はそれぞれの日に分け、端数は持ち越さない", async () => {
    const id = discordId();
    const userId = await account(id);
    const nextDay = midnight + day;

    await record(
      report(chats(id, nextDay - 30 * minute, 20)),
      nextDay - 5 * minute
    );
    expect(await getBalance(db, userId)).toBe(100);
    await record(
      report([
        ...chats(id, nextDay + minute, 1),
        voice(id, nextDay - 150 * second, nextDay + 150 * second),
      ]),
      nextDay + 5 * minute
    );

    expect(await getBalance(db, userId)).toBe(100 + 5 + 2 + 2);
    expect(
      (await progressOf(userId)).map((p) => [p.kind, p.day, p.units, p.points])
    ).toEqual(
      expect.arrayContaining([
        ["chat", midnight, 20, 100],
        ["chat", nextDay, 1, 5],
        ["voice", midnight, 150 * second, 2],
        ["voice", nextDay, 150 * second, 2],
      ])
    );
  });

  it("クールタイムは 0 時をまたいでも続く", async () => {
    const id = discordId();
    const userId = await account(id);
    const nextDay = midnight + day;

    await record(
      report(chats(id, nextDay - 30 * second, 1)),
      nextDay - 10 * second
    );
    await record(
      report([
        ...chats(id, nextDay + 10 * second, 1),
        ...chats(id, nextDay + 40 * second, 1),
      ]),
      nextDay + minute
    );

    expect(await getBalance(db, userId)).toBe(10);
  });

  it("前日の活動は日が変わってから届いても数えるが、それより前は数えない", async () => {
    const id = discordId();
    const userId = await account(id);

    await record(
      report([
        ...chats(id, start - 2 * day, 1),
        ...chats(id, start - day, 1),
        ...chats(id, start, 1),
      ]),
      start
    );

    expect(await getBalance(db, userId)).toBe(10);
  });

  it("前日より前の集計と、2 日より前に受けた報告は消す", async () => {
    const old = discordId();
    const oldUser = await account(old);
    const oldReport = report(chats(old, start, 1));
    await record(oldReport, start);
    const recent = discordId();
    const recentUser = await account(recent);
    await record(report(chats(recent, start + day, 1)), start + day);
    expect(await progressOf(oldUser)).toHaveLength(1);

    const id = discordId();
    await account(id);
    await record(
      report(chats(id, start + 2 * day + 1, 1)),
      start + 2 * day + 1
    );

    expect(await progressOf(oldUser)).toEqual([]);
    expect(await progressOf(recentUser)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(activityReports)
        .where(eq(activityReports.id, oldReport.reportId))
    ).toEqual([]);
  });

  it("1 つの口座の複数の Discord ID で同時に VC にいても、時間は 1 回だけ数える", async () => {
    const [a, b] = [discordId(), discordId()];
    const userId = await account(a, b);

    await record(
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

    await record(
      report([...chats(a, start, 3), ...chats(b, start + 10 * second, 3)]),
      start + 5 * minute
    );

    expect(await getBalance(db, userId)).toBe(15);
  });

  it("同じ報告 ID と同じ中身は二度数えず、中身が違えば断る", async () => {
    const id = discordId();
    const userId = await account(id);
    const input = report([
      ...chats(id, start, 2),
      voice(id, start, start + 4 * minute),
    ]);

    expect(await record(input, start + 5 * minute)).toBe("applied");
    expect(await record(input, start + 10 * minute)).toBe("duplicate");
    await expect(
      record({ ...input, contentHash: "other" }, start + 10 * minute)
    ).rejects.toThrow(ReportConflictError);

    expect(await getBalance(db, userId)).toBe(10 + 4);
  });

  it("端数だけの報告を処理した後に前の報告が再送されても、時間は増えない", async () => {
    const id = discordId();
    const userId = await account(id);
    const a = report([voice(id, start, start + 30 * second)]);
    const b = report([voice(id, start + 30 * second, start + 50 * second)]);

    await record(a, start + minute);
    await record(b, start + 2 * minute);
    expect(await record(a, start + 3 * minute)).toBe("duplicate");

    expect(await progressOf(userId)).toMatchObject([
      { kind: "voice", units: 50 * second, points: 0 },
    ]);
  });

  it("分けて送られた報告をまたいで同じ口座の VC が重なっても、1 回だけ数える", async () => {
    const [a, b] = [discordId(), discordId()];
    const userId = await account(a, b);

    await record(
      report([voice(a, start, start + 6 * minute)]),
      start + 15 * minute
    );
    await record(
      report([voice(b, start + 3 * minute, start + 12 * minute)]),
      start + 15 * minute
    );

    expect(await getBalance(db, userId)).toBe(12);
  });

  it("同じ報告が同時に届いても 1 回だけ数える", async () => {
    const id = discordId();
    const userId = await account(id);
    const input = report(chats(id, start, 3));

    const results = await Promise.all([
      record(input, start + 5 * minute),
      record(input, start + 5 * minute),
    ]);

    expect(results.sort()).toEqual(["applied", "duplicate"]);
    expect(await getBalance(db, userId)).toBe(15);
  });

  it("同じ口座の別の報告が同時に届いても、二重に数えず取りこぼさない", async () => {
    const [a, b, c, d] = [discordId(), discordId(), discordId(), discordId()];
    const receiver = await account(a);
    const sender = await account(b);
    await account(c);
    await account(d);

    await Promise.all([
      record(report(chats(b, start, 25)), start + 30 * minute),
      record(report(chats(b, start, 25)), start + 30 * minute),
      record(report(reactions(b, a, start, 2)), start + 30 * minute),
      record(report(reactions(c, a, start, 2)), start + 30 * minute),
      record(report(reactions(d, a, start, 2)), start + 30 * minute),
    ]);

    expect(await getBalance(db, sender)).toBe(20 * 5 + 5 + 2 * 20);
    expect(await getBalance(db, receiver)).toBe(6 * 10);
  });

  it("読んでから書くまでに別の報告が同じ口座を書き換えたら、読み直してから書く", async () => {
    const [a, b, c] = [discordId(), discordId(), discordId()];
    const giver = await account(a);
    const [toB, toC] = [await account(b), await account(c)];
    await record(report(reactions(a, b, start, 25)), start + 30 * minute);
    // 1 回目の batch は読み込み、2 回目が書き込み
    let calls = 0;
    const interrupting = new Proxy(db, {
      get: (target, property) =>
        property === "batch"
          ? async (items: Parameters<typeof db.batch>[0]) => {
              calls += 1;
              if (calls === 2) {
                await record(
                  report(reactions(a, c, start + 40 * minute + 10 * second, 1)),
                  start + 45 * minute
                );
              }
              return target.batch(items);
            }
          : Reflect.get(target, property),
    });

    await recordActivity(
      interrupting,
      links,
      report(reactions(a, b, start + 40 * minute, 1)),
      () => start + 45 * minute
    );

    expect(calls).toBe(4);
    expect(await getBalance(db, toB)).toBe(5 * 10);
    expect(await getBalance(db, toC)).toBe(10);
    expect(await progressOf(giver)).toMatchObject([
      { units: 26, lastAt: start + 40 * minute + 10 * second },
    ]);
  });

  it("数え終わった時刻より前の VC の時間は数えない", async () => {
    const id = discordId();
    const userId = await account(id);

    await record(
      report([voice(id, start, start + 6 * minute)]),
      start + 6 * minute
    );
    await record(
      report([voice(id, start + 3 * minute, start + 9 * minute)]),
      start + 10 * minute
    );

    expect(await getBalance(db, userId)).toBe(9);
  });

  it("もうポイントにならないチャットでは集計を書き換えない", async () => {
    const id = discordId();
    const userId = await account(id);
    await record(report(chats(id, start, 70)), start + 70 * minute);

    await record(
      report(chats(id, start + 80 * minute, 5)),
      start + 90 * minute
    );

    expect(await getBalance(db, userId)).toBe(150);
    expect(await progressOf(userId)).toMatchObject([
      { units: 70, points: 150, lastAt: start + 69 * minute, version: 1 },
    ]);
  });

  it("口座のない人や連携していない Discord ID の活動は数えず、報告は処理済みにする", async () => {
    const unlinked = discordId();
    const noAccount = discordId();
    subOf.set(noAccount, crypto.randomUUID());
    const input = report([
      ...chats(unlinked, start, 5),
      ...chats(noAccount, start, 5),
    ]);

    expect(await record(input, start + 10 * minute)).toBe("applied");

    const userId = await account(unlinked);
    expect(await record(input, start + 10 * minute)).toBe("duplicate");
    expect(await progressOf(userId)).toEqual([]);
  });

  it("連携を引けなければ何も書かずにエラーにし、送り直せば数える", async () => {
    const id = discordId();
    const userId = await account(id);
    const input = report(chats(id, start, 1));
    const failing: DiscordLinks = async () => {
      throw new DiscordLinksError("down");
    };

    await expect(record(input, start, failing)).rejects.toThrow(
      DiscordLinksError
    );

    expect(await record(input, start)).toBe("applied");
    expect(await getBalance(db, userId)).toBe(5);
  });

  describe("リアクション", () => {
    it("した側は 1〜5 件目が 20 ポイント、6 件目から 5 ポイントで 1 日 200 ポイントまで。された側は 1 件 10 ポイント", async () => {
      const a = discordId();
      const authors = Array.from({ length: 6 }, () => discordId());
      const giver = await account(a);
      const receivers = await Promise.all(authors.map((id) => account(id)));

      await record(
        report(
          authors.flatMap((author, i) =>
            reactions(a, author, start + i * 5 * minute, 5)
          )
        ),
        start + 30 * minute
      );

      expect(await getBalance(db, giver)).toBe(200);
      for (const receiver of receivers) {
        expect(await getBalance(db, receiver)).toBe(50);
      }
      expect(
        await db
          .select({ amount: transactions.amount, memo: transactions.memo })
          .from(transactions)
          .where(eq(transactions.toUserId, receivers[0] as string))
      ).toEqual([{ amount: 50, memo: "リアクションされた" }]);
    });

    it("された側は同じ人からのリアクションを 1 日 5 件まで数える", async () => {
      const [a, b, c] = [discordId(), discordId(), discordId()];
      await account(a);
      await account(b);
      const receiver = await account(c);

      await record(
        report([...reactions(a, c, start, 4), ...reactions(b, c, start, 3)]),
        start + 5 * minute
      );
      await record(
        report(reactions(a, c, start + 5 * minute, 2)),
        start + 10 * minute
      );
      expect(await getBalance(db, receiver)).toBe(80);

      await record(
        report(reactions(a, c, start + day, 1)),
        start + day + minute
      );
      expect(await getBalance(db, receiver)).toBe(90);
    });

    it("した人ごとに 60 秒のクールタイムがあり、チャットとは別に数える", async () => {
      const [a, b] = [discordId(), discordId()];
      const [giver, receiver] = [await account(a), await account(b)];

      await record(
        report([
          ...reactions(a, b, start, 4, 20 * second),
          ...chats(a, start, 1),
        ]),
        start + 2 * minute
      );

      expect(await getBalance(db, giver)).toBe(2 * 20 + 5);
      expect(await getBalance(db, receiver)).toBe(2 * 10);
    });

    it("した側が上限に達しても、された側には付き、クールタイムも進む", async () => {
      const [a, b, c] = [discordId(), discordId(), discordId()];
      const giver = await account(a);
      await account(b);
      const receiver = await account(c);
      await record(report(reactions(a, b, start, 25)), start + 30 * minute);

      await record(
        report(reactions(a, c, start + 30 * minute, 3, 30 * second)),
        start + 35 * minute
      );

      expect(await getBalance(db, giver)).toBe(200);
      expect(await getBalance(db, receiver)).toBe(2 * 10);
    });

    it("自分や同じ口座の別アカウント、口座のない人からのリアクションは数えない", async () => {
      const [a, alt, stranger] = [discordId(), discordId(), discordId()];
      const userId = await account(a, alt);

      await record(
        report([
          ...reactions(a, a, start, 1),
          ...reactions(a, alt, start + minute, 1),
          ...reactions(stranger, a, start + 2 * minute, 1),
        ]),
        start + 5 * minute
      );

      expect(await getBalance(db, userId)).toBe(0);
      expect(await progressOf(userId)).toEqual([]);
    });

    it("書いた人に口座がなくても、した側には数え、クールタイムもかける", async () => {
      const [a, stranger, b] = [discordId(), discordId(), discordId()];
      const giver = await account(a);
      const receiver = await account(b);

      await record(
        report([
          ...reactions(a, stranger, start, 1),
          ...reactions(a, b, start + 30 * second, 1),
          ...reactions(a, stranger, start + 2 * minute, 1),
        ]),
        start + 5 * minute
      );

      expect(await getBalance(db, giver)).toBe(2 * 20);
      expect(await getBalance(db, receiver)).toBe(0);
    });

    describe("取り消し", () => {
      const revokes = (userId: string) =>
        db
          .select({
            amount: transactions.amount,
            memo: transactions.memo,
            toUserId: transactions.toUserId,
          })
          .from(transactions)
          .where(eq(transactions.fromUserId, userId));

      it("120 分以内に外したら、した側からだけ付いた分を引く", async () => {
        const [a, b] = [discordId(), discordId()];
        const [giver, receiver] = [await account(a), await account(b)];
        const first = reaction(a, b, start);
        const second = reaction(a, b, start + 10 * minute);
        await record(report([first, second]), start + 15 * minute);

        await record(
          report([removal(first, start + 120 * minute)]),
          start + 125 * minute
        );
        await record(
          report([removal(second, start + 10 * minute + 121 * minute)]),
          start + 135 * minute
        );

        expect(await getBalance(db, giver)).toBe(20);
        expect(await getBalance(db, receiver)).toBe(20);
        expect(await revokes(giver)).toEqual([
          { amount: 20, memo: "リアクション取り消し", toUserId: null },
        ]);
        expect(
          await db
            .select({ target: reactionGrants.target })
            .from(reactionGrants)
            .where(eq(reactionGrants.userId, giver))
        ).toEqual([{ target: `${second?.messageId}:👍` }]);
      });

      it("同じ報告の中で付けて外しても引き、外してから付け直せばまた付く", async () => {
        const [a, b] = [discordId(), discordId()];
        const giver = await account(a);
        await account(b);
        const added = reaction(a, b, start);

        await record(
          report([
            added,
            removal(added, start + 30 * second),
            { ...added, start: start + 2 * minute, end: start + 2 * minute },
          ]),
          start + 5 * minute
        );
        expect(await getBalance(db, giver)).toBe(20);

        await record(
          report([removal(added, start + 3 * minute)]),
          start + 5 * minute
        );
        await record(
          report([removal(added, start + 4 * minute)]),
          start + 5 * minute
        );
        expect(await getBalance(db, giver)).toBe(0);
        expect(await revokes(giver)).toHaveLength(2);
      });

      it("ポイントが付かなかったリアクションを外しても何もしない", async () => {
        const [a, b] = [discordId(), discordId()];
        const giver = await account(a);
        await account(b);
        const counted = reaction(a, b, start);
        const skipped = reaction(a, b, start + 20 * second);

        await record(
          report([counted, skipped, removal(skipped, start + minute)]),
          start + 2 * minute
        );

        expect(await getBalance(db, giver)).toBe(20);
        expect(await revokes(giver)).toEqual([]);
      });

      it("外しても件数は戻さない", async () => {
        const [a, b] = [discordId(), discordId()];
        const giver = await account(a);
        await account(b);
        const first = reaction(a, b, start);
        await record(
          report([first, ...reactions(a, b, start + minute, 4)]),
          start + 5 * minute
        );

        await record(
          report([
            removal(first, start + 10 * minute),
            ...reactions(a, b, start + 10 * minute, 1),
          ]),
          start + 15 * minute
        );

        expect(await getBalance(db, giver)).toBe(4 * 20 + 5);
      });

      it("残高がマイナスになっても引き、マイナスの間は送金できない", async () => {
        const [a, b] = [discordId(), discordId()];
        const [giver, receiver] = [await account(a), await account(b)];
        const added = reaction(a, b, start);
        await record(report([added]), start + minute);
        await transfer(db, {
          fromUserId: giver,
          toUserId: receiver,
          amount: 20,
          idempotencyKey: crypto.randomUUID(),
          createdAt: 0,
        });

        await record(
          report([removal(added, start + 2 * minute)]),
          start + 3 * minute
        );

        expect(await getBalance(db, giver)).toBe(-20);
        expect(
          await transfer(db, {
            fromUserId: giver,
            toUserId: receiver,
            amount: 1,
            idempotencyKey: crypto.randomUUID(),
            createdAt: 0,
          })
        ).toEqual({ status: "insufficient_balance" });
      });
    });

    it("チャットと VC の 1 日の上限とは別に数える", async () => {
      const [a, b] = [discordId(), discordId()];
      const giver = await account(a);
      await account(b);

      await record(
        report([
          ...chats(a, start, 80),
          voice(a, start, start + 200 * minute),
          ...reactions(a, b, start, 1),
        ]),
        start + 205 * minute
      );

      expect(await getBalance(db, giver)).toBe(300 + 20);
    });
  });
});

describe("PUT /activity-reports/:reportId", () => {
  const put = (
    reportId: string,
    body: unknown,
    options: { token?: string; env?: Partial<Cloudflare.Env> } = {}
  ) =>
    app.request(
      `/activity-reports/${reportId}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${options.token ?? env.BOT_API_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
      {
        ...env,
        DISCORD_LINKS_JSON: JSON.stringify(Object.fromEntries(subOf)),
        ...options.env,
      }
    );

  it("活動を記録し、同じ ID と中身なら成功を返し、中身が違えば 409", async () => {
    const [a, b] = [discordId(), discordId()];
    const [giver, receiver] = [await account(a), await account(b)];
    const reportId = crypto.randomUUID();
    const body = {
      events: [...chats(a, start, 1), ...reactions(a, b, start, 1)],
    };

    expect((await put(reportId, body)).status).toBe(204);
    expect((await put(reportId, body)).status).toBe(204);
    expect((await put(reportId, { events: chats(a, start, 1) })).status).toBe(
      409
    );

    expect(await getBalance(db, giver)).toBe(5 + 20);
    expect(await getBalance(db, receiver)).toBe(10);
  });

  it("書いた人がわからないリアクションはそのイベントだけ捨てる", async () => {
    const id = discordId();
    const userId = await account(id);

    const response = await put(crypto.randomUUID(), {
      events: [
        {
          kind: "reaction",
          discordId: id,
          messageId: "1",
          emoji: "👍",
          start,
          end: start,
        },
        ...chats(id, start, 1),
      ],
    });

    expect(response.status).toBe(204);
    expect(await getBalance(db, userId)).toBe(5);
  });

  it("連携を引けないときは 503 で、記録しない", async () => {
    const id = discordId();
    await account(id);
    const reportId = crypto.randomUUID();

    const response = await put(
      reportId,
      { events: chats(id, start, 1) },
      { env: { DISCORD_LINKS_JSON: undefined } }
    );

    expect(response.status).toBe(503);
    expect(
      await db
        .select()
        .from(activityReports)
        .where(eq(activityReports.id, reportId))
    ).toEqual([]);
  });

  it("トークンが違えば受け付けない", async () => {
    expect(
      (await put("r1", { events: [] }, { token: "wrong-token" })).status
    ).toBe(401);
  });

  it("形のおかしい報告は受け付けない", async () => {
    const id = discordId();
    const event = (fields: Record<string, unknown>) => ({
      events: [{ discordId: id, kind: "voice", start, end: start, ...fields }],
    });
    for (const body of [
      {},
      { events: "x" },
      { events: Array.from({ length: 1001 }, () => chats(id, start, 1)[0]) },
      event({ discordId: "abc" }),
      event({ kind: "unknown" }),
      event({ start: 1.5 }),
      event({ start: -1, end: 0 }),
      event({ end: start - 1 }),
      event({ kind: "chat", end: start + 1 }),
      event({
        kind: "reaction",
        messageId: "1",
        emoji: "👍",
        messageAuthorDiscordId: "abc",
      }),
      event({ kind: "reaction", messageAuthorDiscordId: "1", emoji: "👍" }),
      event({ kind: "reaction_remove", messageId: "x", emoji: "👍" }),
      event({ kind: "reaction_remove", messageId: "1", emoji: "" }),
    ]) {
      expect((await put(crypto.randomUUID(), body)).status).toBe(400);
    }
    expect((await put("a.b", { events: [] })).status).toBe(404);
  });
});
