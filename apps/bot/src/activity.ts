export type ReactionTarget = { messageId: string; emoji: string };

// ミリ秒
export type ActivityEvent =
  | { discordId: string; kind: "chat" | "voice"; start: number; end: number }
  | (ReactionTarget & {
      discordId: string;
      kind: "reaction";
      messageAuthorDiscordId: string;
      start: number;
      end: number;
    })
  | (ReactionTarget & {
      discordId: string;
      kind: "reaction_remove";
      start: number;
      end: number;
    });

export class ActivityTracker {
  #events: ActivityEvent[] = [];
  readonly #inVoice = new Map<string, number>();

  recordMessage(discordId: string, at: number): void {
    this.#events.push({ discordId, kind: "chat", start: at, end: at });
  }

  recordReaction(
    discordId: string,
    messageAuthorDiscordId: string,
    target: ReactionTarget,
    at: number
  ): void {
    this.#events.push({
      discordId,
      kind: "reaction",
      messageAuthorDiscordId,
      ...target,
      start: at,
      end: at,
    });
  }

  recordReactionRemove(
    discordId: string,
    target: ReactionTarget,
    at: number
  ): void {
    this.#events.push({
      discordId,
      kind: "reaction_remove",
      ...target,
      start: at,
      end: at,
    });
  }

  joinVoice(discordId: string, at: number): void {
    if (!this.#inVoice.has(discordId)) {
      this.#inVoice.set(discordId, at);
    }
  }

  leaveVoice(discordId: string, at: number): void {
    this.#cutVoice(discordId, at);
    this.#inVoice.delete(discordId);
  }

  leaveAllVoice(at: number): void {
    for (const discordId of [...this.#inVoice.keys()]) {
      this.leaveVoice(discordId, at);
    }
  }

  syncVoice(present: Iterable<string>, at: number): void {
    const ids = new Set(present);
    for (const discordId of [...this.#inVoice.keys()]) {
      if (!ids.has(discordId)) {
        this.leaveVoice(discordId, at);
      }
    }
    for (const discordId of ids) {
      this.joinVoice(discordId, at);
    }
  }

  drain(at: number): ActivityEvent[] {
    for (const discordId of this.#inVoice.keys()) {
      this.#cutVoice(discordId, at);
    }
    const events = this.#events;
    this.#events = [];
    return events;
  }

  #cutVoice(discordId: string, at: number): void {
    const since = this.#inVoice.get(discordId);
    if (since === undefined || at <= since) {
      return;
    }
    this.#events.push({ discordId, kind: "voice", start: since, end: at });
    this.#inVoice.set(discordId, at);
  }
}
