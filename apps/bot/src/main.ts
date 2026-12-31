import type { VoiceState } from "discord.js";
import {
  Client,
  Events,
  GatewayDispatchEvents,
  GatewayIntentBits,
} from "discord.js";
import { ActivityTracker } from "./activity.js";
import { parseDiscordIds } from "./env.js";
import {
  ActivityReporter,
  fileQueueStore,
  memoryQueueStore,
  sendToApi,
} from "./reporter.js";

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
};

const token = requireEnv("DISCORD_BOT_TOKEN");
const apiUrl = requireEnv("API_URL");
const apiToken = requireEnv("BOT_API_TOKEN");
const guildIds = parseDiscordIds(
  "DISCORD_GUILD_IDS",
  process.env.DISCORD_GUILD_IDS
);

const REPORT_INTERVAL_MS = 5 * 60 * 1000;

const tracker = new ActivityTracker();
const queueFile = process.env.BOT_QUEUE_FILE;
const reporter = new ActivityReporter(
  tracker,
  sendToApi(apiUrl, apiToken),
  queueFile ? fileQueueStore(queueFile) : memoryQueueStore()
);

const report = () =>
  reporter.flush(Date.now()).catch((error: unknown) => {
    console.error("failed to report activity", error);
  });

const isInVoice = (state: VoiceState): boolean =>
  guildIds.has(state.guild.id) &&
  state.channelId !== null &&
  state.channelId !== state.guild.afkChannelId &&
  state.member?.user.bot !== true;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessageReactions,
  ],
});

const inVoiceNow = function* () {
  for (const guild of client.guilds.cache.values()) {
    for (const state of guild.voiceStates.cache.values()) {
      if (isInVoice(state)) {
        yield state.id;
      }
    }
  }
};

client.once(Events.ClientReady, (ready) => {
  console.log(`logged in as ${ready.user.tag}`);
  setInterval(() => void report(), REPORT_INTERVAL_MS);
});

// 切断中の入退室は届かないことがある
const stopVoice = () => tracker.leaveAllVoice(Date.now());
const syncVoice = () => tracker.syncVoice(inVoiceNow(), Date.now());
client.on(Events.ShardReconnecting, stopVoice);
client.on(Events.ShardDisconnect, stopVoice);
client.on(Events.ShardReady, syncVoice);
client.on(Events.ShardResume, syncVoice);

client.on(Events.MessageCreate, (message) => {
  if (
    message.inGuild() &&
    guildIds.has(message.guildId) &&
    !message.author.bot &&
    !message.system
  ) {
    tracker.recordMessage(message.author.id, message.createdTimestamp);
  }
});

type ReactionRemove = {
  user_id: string;
  guild_id?: string;
  message_id: string;
  emoji: { id: string | null; name: string | null };
};
type ReactionAdd = ReactionRemove & {
  message_author_id?: string;
  member?: { user?: { bot?: boolean } };
};

const targetOf = (data: ReactionRemove) => {
  const emoji = data.emoji.id ?? data.emoji.name;
  return emoji ? { messageId: data.message_id, emoji } : undefined;
};

// メッセージがキャッシュになくても書いた人がわかるよう、生のイベントを使う
client.ws.on(GatewayDispatchEvents.MessageReactionAdd, (data: ReactionAdd) => {
  const target = targetOf(data);
  if (
    data.guild_id !== undefined &&
    guildIds.has(data.guild_id) &&
    data.member?.user?.bot !== true &&
    data.message_author_id !== undefined &&
    data.message_author_id !== data.user_id &&
    target !== undefined
  ) {
    tracker.recordReaction(
      data.user_id,
      data.message_author_id,
      target,
      Date.now()
    );
  }
});

// まとめて消されたときやメッセージの削除では引かない
client.ws.on(
  GatewayDispatchEvents.MessageReactionRemove,
  (data: ReactionRemove) => {
    const target = targetOf(data);
    if (
      data.guild_id !== undefined &&
      guildIds.has(data.guild_id) &&
      target !== undefined
    ) {
      tracker.recordReactionRemove(data.user_id, target, Date.now());
    }
  }
);

client.on(Events.VoiceStateUpdate, (before, after) => {
  const now = Date.now();
  if (isInVoice(after)) {
    tracker.joinVoice(after.id, now);
  } else if (isInVoice(before)) {
    tracker.leaveVoice(after.id, now);
  }
});

let stopping = false;
const shutdown = (code: number) => {
  if (stopping) {
    return;
  }
  stopping = true;
  stopVoice();
  void report()
    .then(() => client.destroy())
    .finally(() => process.exit(code));
};
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => shutdown(0));
}
for (const event of ["uncaughtException", "unhandledRejection"]) {
  process.once(event, (error: unknown) => {
    console.error(event, error);
    shutdown(1);
  });
}

await client.login(token);
