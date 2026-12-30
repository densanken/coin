import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { ActivityEvent, ActivityTracker } from "./activity.js";

export type ActivityReport = { reportId: string; events: ActivityEvent[] };

export type SendReport = (report: ActivityReport) => Promise<void>;

export class ReportRejectedError extends Error {
  constructor(status: number) {
    super(`activity report rejected: ${status}`);
    this.name = "ReportRejectedError";
  }
}

export const sendToApi =
  (apiUrl: string, token: string): SendReport =>
  async ({ reportId, events }) => {
    const response = await fetch(
      new URL(`/activity-reports/${encodeURIComponent(reportId)}`, apiUrl),
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ events }),
        signal: AbortSignal.timeout(30_000),
      }
    );
    if (response.status === 400 || response.status === 409) {
      throw new ReportRejectedError(response.status);
    }
    if (!response.ok) {
      throw new Error(`activity report failed: ${response.status}`);
    }
  };

export type QueueStore = {
  load(): ActivityReport[];
  save(reports: ActivityReport[]): void;
};

export const memoryQueueStore = (): QueueStore => ({
  load: () => [],
  save: () => {},
});

export const fileQueueStore = (path: string): QueueStore => ({
  load: () => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as ActivityReport[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }
  },
  save: (reports) => {
    if (reports.length === 0) {
      rmSync(path, { force: true });
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(reports));
    renameSync(`${path}.tmp`, path);
  },
});

// API の MAX_EVENTS と同じ
const MAX_EVENTS = 1000;

export class ActivityReporter {
  readonly #tracker: ActivityTracker;
  readonly #send: SendReport;
  readonly #store: QueueStore;
  readonly #queue: ActivityReport[];
  #sending: Promise<void> | undefined;

  constructor(
    tracker: ActivityTracker,
    send: SendReport,
    store: QueueStore = memoryQueueStore()
  ) {
    this.#tracker = tracker;
    this.#send = send;
    this.#store = store;
    this.#queue = store.load();
  }

  get pending(): number {
    return this.#queue.length;
  }

  flush(at: number): Promise<void> {
    this.#sending ??= this.#flush(at).finally(() => {
      this.#sending = undefined;
    });
    return this.#sending;
  }

  async #flush(at: number): Promise<void> {
    const events = this.#tracker.drain(at).sort((a, b) => a.start - b.start);
    for (let i = 0; i < events.length; i += MAX_EVENTS) {
      this.#queue.push({
        reportId: crypto.randomUUID(),
        events: events.slice(i, i + MAX_EVENTS),
      });
    }
    if (events.length > 0) {
      this.#store.save(this.#queue);
    }
    for (let report = this.#queue[0]; report; report = this.#queue[0]) {
      try {
        await this.#send(report);
      } catch (error) {
        if (!(error instanceof ReportRejectedError)) {
          throw error;
        }
        console.error("dropped activity report", report.reportId, error);
      }
      this.#queue.shift();
      this.#store.save(this.#queue);
    }
  }
}
