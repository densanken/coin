import { describe, expect, it } from "vitest";
import { ActivityTracker } from "./activity.js";
import type { ActivityReport } from "./reporter.js";
import { ActivityReporter } from "./reporter.js";

const minute = 60 * 1000;

const chat = (discordId: string, at: number) => ({
  discordId,
  kind: "chat",
  start: at,
  end: at,
});
const voice = (discordId: string, start: number, end: number) => ({
  discordId,
  kind: "voice",
  start,
  end,
});

describe("ActivityTracker", () => {
  it("チャットの時刻をそのまま貯める", () => {
    const tracker = new ActivityTracker();
    tracker.recordMessage("1", 0);
    tracker.recordMessage("1", 1000);
    tracker.recordMessage("2", 0);

    expect(tracker.drain(minute)).toEqual([
      chat("1", 0),
      chat("1", 1000),
      chat("2", 0),
    ]);
    expect(tracker.drain(minute)).toEqual([]);
  });

  it("VC にいた時間帯を貯め、いる間は取り出すたびに区切る", () => {
    const tracker = new ActivityTracker();
    tracker.joinVoice("1", 0);

    expect(tracker.drain(5 * minute)).toEqual([voice("1", 0, 5 * minute)]);
    tracker.leaveVoice("1", 7 * minute);
    expect(tracker.drain(10 * minute)).toEqual([
      voice("1", 5 * minute, 7 * minute),
    ]);
    expect(tracker.drain(20 * minute)).toEqual([]);
  });

  it("入ったままチャンネルを移っても区切らない", () => {
    const tracker = new ActivityTracker();
    tracker.joinVoice("1", 0);
    tracker.joinVoice("1", minute);

    expect(tracker.drain(2 * minute)).toEqual([voice("1", 0, 2 * minute)]);
  });

  it("接続が切れている間は数えず、つながったら VC にいる人に合わせる", () => {
    const tracker = new ActivityTracker();
    tracker.joinVoice("stays", 0);
    tracker.joinVoice("leaves", 0);

    tracker.leaveAllVoice(2 * minute);
    tracker.syncVoice(["stays", "joins"], 10 * minute);

    expect(tracker.drain(13 * minute)).toEqual([
      voice("stays", 0, 2 * minute),
      voice("leaves", 0, 2 * minute),
      voice("stays", 10 * minute, 13 * minute),
      voice("joins", 10 * minute, 13 * minute),
    ]);
  });

  it("つながり直したとき、いなくなった人は数えるのをやめる", () => {
    const tracker = new ActivityTracker();
    tracker.joinVoice("1", 0);
    tracker.joinVoice("2", 0);

    tracker.syncVoice(["1"], minute);

    expect(tracker.drain(3 * minute)).toEqual([
      voice("2", 0, minute),
      voice("1", 0, 3 * minute),
    ]);
  });
});

describe("ActivityReporter", () => {
  it("送れなかった報告は同じ ID で送り直し、その間の活動は次の報告に入れる", async () => {
    const tracker = new ActivityTracker();
    const sent: ActivityReport[] = [];
    let fail = true;
    const reporter = new ActivityReporter(tracker, async (report) => {
      sent.push(report);
      if (fail) {
        throw new Error("network");
      }
    });

    tracker.recordMessage("1", 0);
    await expect(reporter.flush(0)).rejects.toThrow("network");
    tracker.recordMessage("2", 0);
    fail = false;
    await reporter.flush(0);
    await reporter.flush(0);

    expect(sent.map((r) => r.reportId)).toEqual([
      sent[0]?.reportId,
      sent[0]?.reportId,
      expect.not.stringMatching(sent[0]?.reportId ?? ""),
    ]);
    expect(sent.map((r) => r.events.map((e) => e.discordId))).toEqual([
      ["1"],
      ["1"],
      ["2"],
    ]);
  });

  it("活動がなければ送らない", async () => {
    const sent: ActivityReport[] = [];
    const reporter = new ActivityReporter(new ActivityTracker(), async (r) => {
      sent.push(r);
    });

    await reporter.flush(0);

    expect(sent).toEqual([]);
  });

  it("多すぎる活動は分けて送る", async () => {
    const tracker = new ActivityTracker();
    for (let i = 0; i < 2500; i++) {
      tracker.recordMessage(String(i), 0);
    }
    const sent: ActivityReport[] = [];
    const reporter = new ActivityReporter(tracker, async (r) => {
      sent.push(r);
    });

    await reporter.flush(0);

    expect(sent.map((r) => r.events.length)).toEqual([1000, 1000, 500]);
    expect(new Set(sent.map((r) => r.reportId)).size).toBe(3);
  });
});
