import type { ActivityEvent, ActivityTracker } from "./activity.js";

export type ActivityReport = { reportId: string; events: ActivityEvent[] };

export type SendReport = (report: ActivityReport) => Promise<void>;

export const sendToApi =
  (apiUrl: string, token: string): SendReport =>
  async (report) => {
    const response = await fetch(new URL("/bot/activity", apiUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`activity report failed: ${response.status}`);
    }
  };

// API の MAX_EVENTS と同じ
const MAX_EVENTS = 1000;

export class ActivityReporter {
  readonly #tracker: ActivityTracker;
  readonly #send: SendReport;
  readonly #queue: ActivityReport[] = [];
  #sending: Promise<void> | undefined;

  constructor(tracker: ActivityTracker, send: SendReport) {
    this.#tracker = tracker;
    this.#send = send;
  }

  flush(at: number): Promise<void> {
    this.#sending ??= this.#flush(at).finally(() => {
      this.#sending = undefined;
    });
    return this.#sending;
  }

  async #flush(at: number): Promise<void> {
    if (this.#queue.length === 0) {
      const events = this.#tracker.drain(at);
      for (let i = 0; i < events.length; i += MAX_EVENTS) {
        this.#queue.push({
          reportId: crypto.randomUUID(),
          events: events.slice(i, i + MAX_EVENTS),
        });
      }
    }
    for (let report = this.#queue[0]; report; report = this.#queue[0]) {
      await this.#send(report);
      this.#queue.shift();
    }
  }
}
