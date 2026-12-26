import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, it } from "vitest";
import { syncAccount } from "./accounts.js";
import { discordAccounts, users } from "./schema.js";

const db = drizzle(env.DB);
// DB はテスト間で共有される
const sub = () => crypto.randomUUID();
const discordId = () =>
  String(100_000_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e15)));
const discordIdsOf = async (userId: string) =>
  (
    await db
      .select({ discordId: discordAccounts.discordId })
      .from(discordAccounts)
      .where(eq(discordAccounts.userId, userId))
      .all()
  )
    .map((row) => row.discordId)
    .sort();

it("初めてのログインで口座を作り、Discord ID を結び付ける", async () => {
  const oidcSub = sub();
  const ids = [discordId(), discordId()].sort();

  const userId = await syncAccount(db, { oidcSub, discordIds: ids });

  expect(
    await db.select().from(users).where(eq(users.id, userId)).get()
  ).toEqual({ id: userId, oidcSub });
  expect(await discordIdsOf(userId)).toEqual(ids);
});

it("2 回目以降は同じ口座を返し、Discord ID を受け取った一覧に合わせる", async () => {
  const oidcSub = sub();
  const kept = discordId();
  const removed = discordId();
  const added = discordId();
  const userId = await syncAccount(db, {
    oidcSub,
    discordIds: [kept, removed],
  });

  expect(await syncAccount(db, { oidcSub, discordIds: [kept, added] })).toBe(
    userId
  );

  expect(await discordIdsOf(userId)).toEqual([added, kept].sort());
});

it("別の口座に付いていた Discord ID は付け替える", async () => {
  const moved = discordId();
  const before = await syncAccount(db, { oidcSub: sub(), discordIds: [moved] });

  const after = await syncAccount(db, { oidcSub: sub(), discordIds: [moved] });

  expect(await discordIdsOf(before)).toEqual([]);
  expect(await discordIdsOf(after)).toEqual([moved]);
});

it("Discord アカウントがすべて外されたら結び付きもすべて消す", async () => {
  const oidcSub = sub();
  const userId = await syncAccount(db, {
    oidcSub,
    discordIds: [discordId(), discordId()],
  });

  await syncAccount(db, { oidcSub, discordIds: [] });

  expect(await discordIdsOf(userId)).toEqual([]);
});

it("Discord ID が D1 のパラメータ数の上限（100）より多くても結び付けられる", async () => {
  const ids = Array.from({ length: 150 }, discordId).sort();

  const userId = await syncAccount(db, { oidcSub: sub(), discordIds: ids });

  expect(await discordIdsOf(userId)).toEqual(ids);
});

it("Discord ID がなくても口座は作る", async () => {
  const userId = await syncAccount(db, { oidcSub: sub(), discordIds: [] });

  expect(await discordIdsOf(userId)).toEqual([]);
});
