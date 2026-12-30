import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it } from "vitest";
import {
  consume,
  getBalance,
  grant,
  IdempotencyKeyConflictError,
  transfer,
} from "./ledger.js";
import { findBalanceMismatches } from "./reconcile.js";
import { balances, transactions, users } from "./schema.js";

const db = drizzle(env.DB);
const createdAt = 1_800_000_000;

// 取引は削除できないので、テストごとに別のユーザーとキーを使う
let alice: string;
let bob: string;
let key: (name: string) => string;

beforeEach(async () => {
  const run = crypto.randomUUID();
  alice = `${run}:alice`;
  bob = `${run}:bob`;
  key = (name) => `${run}:${name}`;
  await db.insert(users).values([{ id: alice }, { id: bob }]);
});

describe("grant", () => {
  it("残高を増やす", async () => {
    expect(
      await grant(db, {
        toUserId: alice,
        amount: 10,
        idempotencyKey: key("g1"),
        createdAt,
        memo: "アドカレ参加",
      })
    ).toMatchObject({ status: "applied" });
    expect(await getBalance(db, alice)).toBe(10);
    expect(
      await db
        .select({ createdAt: transactions.createdAt, memo: transactions.memo })
        .from(transactions)
        .where(eq(transactions.idempotencyKey, key("g1")))
    ).toEqual([{ createdAt, memo: "アドカレ参加" }]);
  });

  it("同じ idempotencyKey では二重に付与しない", async () => {
    const input = {
      toUserId: alice,
      amount: 10,
      idempotencyKey: key("g1"),
      createdAt,
    };
    const first = await grant(db, input);
    expect(await grant(db, { ...input, createdAt: createdAt + 60 })).toEqual({
      status: "duplicate",
      transactionId: first.transactionId,
    });
    expect(await getBalance(db, alice)).toBe(10);
  });

  it("同じ idempotencyKey で中身が違えばエラーにする", async () => {
    const input = {
      toUserId: alice,
      amount: 10,
      idempotencyKey: key("g1"),
      createdAt,
    };
    await grant(db, input);
    await expect(grant(db, { ...input, amount: 999 })).rejects.toThrow(
      IdempotencyKeyConflictError
    );
    await expect(grant(db, { ...input, toUserId: bob })).rejects.toThrow(
      IdempotencyKeyConflictError
    );
    await expect(grant(db, { ...input, memo: "別の理由" })).rejects.toThrow(
      IdempotencyKeyConflictError
    );
    expect(await getBalance(db, alice)).toBe(10);
    expect(await getBalance(db, bob)).toBe(0);
  });

  it("存在しないユーザーには付与できない", async () => {
    await expect(
      grant(db, {
        toUserId: key("ghost"),
        amount: 1,
        idempotencyKey: key("g1"),
        createdAt,
      })
    ).rejects.toThrow();
  });

  it("0 以下や小数の量は受け付けない", async () => {
    for (const amount of [0, -1, 1.5]) {
      await expect(
        grant(db, {
          toUserId: alice,
          amount,
          idempotencyKey: key(`g${amount}`),
          createdAt,
        })
      ).rejects.toThrow();
    }
  });
});

describe("transfer", () => {
  beforeEach(async () => {
    await grant(db, {
      toUserId: alice,
      amount: 10,
      idempotencyKey: key("seed"),
      createdAt,
    });
  });

  it("送り手から受け手へ移す", async () => {
    expect(
      await transfer(db, {
        fromUserId: alice,
        toUserId: bob,
        amount: 4,
        idempotencyKey: key("t1"),
        createdAt,
        memo: "お礼",
      })
    ).toMatchObject({ status: "applied" });
    expect(await getBalance(db, alice)).toBe(6);
    expect(await getBalance(db, bob)).toBe(4);
    expect(
      await db
        .select({ memo: transactions.memo })
        .from(transactions)
        .where(eq(transactions.idempotencyKey, key("t1")))
    ).toEqual([{ memo: "お礼" }]);
  });

  it("残高ちょうどなら送れる", async () => {
    expect(
      await transfer(db, {
        fromUserId: alice,
        toUserId: bob,
        amount: 10,
        idempotencyKey: key("t1"),
        createdAt,
      })
    ).toMatchObject({ status: "applied" });
    expect(await getBalance(db, alice)).toBe(0);
    expect(await getBalance(db, bob)).toBe(10);
  });

  it("残高が足りなければ移さない", async () => {
    expect(
      await transfer(db, {
        fromUserId: alice,
        toUserId: bob,
        amount: 11,
        idempotencyKey: key("t1"),
        createdAt,
      })
    ).toEqual({ status: "insufficient_balance" });
    expect(await getBalance(db, alice)).toBe(10);
  });

  it("一度も受け取っていない人からは送れない", async () => {
    expect(
      await transfer(db, {
        fromUserId: bob,
        toUserId: alice,
        amount: 1,
        idempotencyKey: key("t1"),
        createdAt,
      })
    ).toEqual({ status: "insufficient_balance" });
    expect(await getBalance(db, alice)).toBe(10);
    expect(await getBalance(db, bob)).toBe(0);
  });

  it("存在しないユーザーには送れない", async () => {
    await expect(
      transfer(db, {
        fromUserId: alice,
        toUserId: key("ghost"),
        amount: 1,
        idempotencyKey: key("t1"),
        createdAt,
      })
    ).rejects.toThrow();
    expect(await getBalance(db, alice)).toBe(10);
  });

  it("同じ idempotencyKey では二重に送らない", async () => {
    const input = {
      fromUserId: alice,
      toUserId: bob,
      amount: 4,
      idempotencyKey: key("t1"),
      createdAt,
    };
    const first = await transfer(db, input);
    expect(await transfer(db, input)).toEqual({
      ...first,
      status: "duplicate",
    });
    expect(await getBalance(db, alice)).toBe(6);
  });

  it("同じ idempotencyKey で中身が違えばエラーにする", async () => {
    const input = {
      fromUserId: alice,
      toUserId: bob,
      amount: 4,
      idempotencyKey: key("t1"),
      createdAt,
    };
    await transfer(db, input);
    await expect(transfer(db, { ...input, amount: 5 })).rejects.toThrow(
      IdempotencyKeyConflictError
    );
    await expect(
      transfer(db, { ...input, idempotencyKey: key("seed") })
    ).rejects.toThrow(IdempotencyKeyConflictError);
    expect(await getBalance(db, alice)).toBe(6);
  });

  it("入力の文字列を SQL として解釈しない", async () => {
    const injection = "x' OR 1=1; DROP TABLE users; --";
    expect(
      await transfer(db, {
        fromUserId: alice,
        toUserId: bob,
        amount: 1,
        idempotencyKey: key(injection),
        createdAt,
      })
    ).toMatchObject({ status: "applied" });
    expect(await getBalance(db, injection)).toBe(0);
    expect(await getBalance(db, alice)).toBe(9);
    expect(await getBalance(db, bob)).toBe(1);
  });

  it("台帳の関数を通らない書き込みでも残高はマイナスにならない", async () => {
    await expect(
      db.insert(transactions).values({
        id: key("direct"),
        idempotencyKey: key("direct"),
        fromUserId: bob,
        toUserId: alice,
        amount: 1,
        createdAt,
      })
    ).rejects.toThrow();
    expect(await getBalance(db, alice)).toBe(10);
  });

  it("自分自身には送れない", async () => {
    await expect(
      transfer(db, {
        fromUserId: alice,
        toUserId: alice,
        amount: 1,
        idempotencyKey: key("t1"),
        createdAt,
      })
    ).rejects.toThrow();
  });
});

describe("consume", () => {
  beforeEach(async () => {
    await grant(db, {
      toUserId: alice,
      amount: 10,
      idempotencyKey: key("seed"),
      createdAt,
    });
  });

  it("残高を減らし、誰にも渡さない", async () => {
    expect(
      await consume(db, {
        fromUserId: alice,
        amount: 4,
        idempotencyKey: key("c1"),
        createdAt,
        memo: "スタンプ購入",
      })
    ).toMatchObject({ status: "applied" });
    expect(await getBalance(db, alice)).toBe(6);
    expect(
      await db
        .select({ toUserId: transactions.toUserId, memo: transactions.memo })
        .from(transactions)
        .where(eq(transactions.idempotencyKey, key("c1")))
    ).toEqual([{ toUserId: null, memo: "スタンプ購入" }]);
  });

  it("残高が足りなければ消費しない", async () => {
    expect(
      await consume(db, {
        fromUserId: alice,
        amount: 11,
        idempotencyKey: key("c1"),
        createdAt,
      })
    ).toEqual({ status: "insufficient_balance" });
    expect(
      await consume(db, {
        fromUserId: bob,
        amount: 1,
        idempotencyKey: key("c2"),
        createdAt,
      })
    ).toEqual({ status: "insufficient_balance" });
    expect(await getBalance(db, alice)).toBe(10);
  });

  it("同じ idempotencyKey では二重に消費しない", async () => {
    const input = {
      fromUserId: alice,
      amount: 4,
      idempotencyKey: key("c1"),
      createdAt,
    };
    const first = await consume(db, input);
    expect(await consume(db, input)).toEqual({ ...first, status: "duplicate" });
    expect(await getBalance(db, alice)).toBe(6);
  });

  it("送金で使った idempotencyKey では消費できない", async () => {
    const input = {
      fromUserId: alice,
      amount: 4,
      idempotencyKey: key("t1"),
      createdAt,
    };
    await transfer(db, { ...input, toUserId: bob });
    await expect(consume(db, input)).rejects.toThrow(
      IdempotencyKeyConflictError
    );
    expect(await getBalance(db, alice)).toBe(6);
  });

  it("送り手も受け手もない取引は記録できない", async () => {
    await expect(
      db.insert(transactions).values({
        id: key("direct"),
        idempotencyKey: key("direct"),
        amount: 1,
        createdAt,
      })
    ).rejects.toThrow();
  });
});

describe("transactions", () => {
  beforeEach(async () => {
    await grant(db, {
      toUserId: alice,
      amount: 10,
      idempotencyKey: key("seed"),
      createdAt,
    });
  });

  it("書き換えられない", async () => {
    await expect(
      db
        .update(transactions)
        .set({ amount: 999 })
        .where(eq(transactions.idempotencyKey, key("seed")))
    ).rejects.toThrow();
    expect(await getBalance(db, alice)).toBe(10);
  });

  it("削除できない", async () => {
    await expect(
      db
        .delete(transactions)
        .where(eq(transactions.idempotencyKey, key("seed")))
    ).rejects.toThrow();
    expect(await getBalance(db, alice)).toBe(10);
  });
});

describe("findBalanceMismatches", () => {
  const mismatchesOf = async (...userIds: string[]) =>
    (await findBalanceMismatches(db)).filter((m) => userIds.includes(m.userId));

  it("付与・送金・消費のあとも、残高は取引の合計と一致する", async () => {
    await grant(db, {
      toUserId: alice,
      amount: 10,
      idempotencyKey: key("g1"),
      createdAt,
    });
    await grant(db, {
      toUserId: bob,
      amount: 5,
      idempotencyKey: key("g2"),
      createdAt,
    });
    const send = (
      fromUserId: string,
      toUserId: string,
      amount: number,
      name: string
    ) =>
      transfer(db, {
        fromUserId,
        toUserId,
        amount,
        idempotencyKey: key(name),
        createdAt,
      });
    await send(alice, bob, 3, "t1");
    await send(bob, alice, 6, "t2");
    await send(alice, bob, 100, "t3");
    await send(alice, bob, 3, "t1");
    await consume(db, {
      fromUserId: alice,
      amount: 2,
      idempotencyKey: key("c1"),
      createdAt,
    });
    await consume(db, {
      fromUserId: bob,
      amount: 50,
      idempotencyKey: key("c2"),
      createdAt,
    });

    expect(await getBalance(db, alice)).toBe(11);
    expect(await getBalance(db, bob)).toBe(2);
    expect(await mismatchesOf(alice, bob)).toEqual([]);
  });

  it("残高が取引の合計とずれていれば見つける", async () => {
    await grant(db, {
      toUserId: alice,
      amount: 10,
      idempotencyKey: key("g1"),
      createdAt,
    });
    await db
      .update(balances)
      .set({ balance: 999 })
      .where(eq(balances.userId, alice));

    expect(await mismatchesOf(alice, bob)).toEqual([
      { userId: alice, stored: 999, computed: 10 },
    ]);
  });
});
