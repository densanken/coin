// 連携していない Discord ID は null。取得に失敗したら DiscordLinksError を投げる
export type DiscordLinks = (
  discordIds: string[]
) => Promise<Map<string, string | null>>;

export class DiscordLinksError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DiscordLinksError";
  }
}

const BATCH_SIZE = 100;

const isLink = (
  value: unknown
): value is { discord_id: string; sub: unknown } =>
  typeof value === "object" &&
  value !== null &&
  "discord_id" in value &&
  typeof value.discord_id === "string" &&
  "sub" in value &&
  (value.sub === null || typeof value.sub === "string");

// 問い合わせ先の API は未提供なので、形は仮
export const httpDiscordLinks =
  (config: {
    url: string;
    clientId: string;
    clientSecret: string;
  }): DiscordLinks =>
  async (discordIds) => {
    const owners = new Map<string, string | null>();
    for (let i = 0; i < discordIds.length; i += BATCH_SIZE) {
      const batch = discordIds.slice(i, i + BATCH_SIZE);
      let body: unknown;
      try {
        const response = await fetch(config.url, {
          method: "POST",
          headers: {
            authorization: `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ discord_ids: batch }),
        });
        if (!response.ok) {
          throw new Error(`status ${response.status}`);
        }
        body = await response.json();
      } catch (error) {
        throw new DiscordLinksError("discord links request failed", {
          cause: error,
        });
      }
      const links =
        typeof body === "object" && body !== null && "links" in body
          ? body.links
          : undefined;
      if (!Array.isArray(links) || !links.every(isLink)) {
        throw new DiscordLinksError("discord links response is invalid");
      }
      for (const link of links) {
        owners.set(link.discord_id, link.sub as string | null);
      }
      if (batch.some((id) => !owners.has(id))) {
        throw new DiscordLinksError("discord links response is incomplete");
      }
    }
    return owners;
  };

// 手元の開発用。{"<Discord ID>": "<sub>"}
export const staticDiscordLinks =
  (json: string): DiscordLinks =>
  async (discordIds) => {
    const table = JSON.parse(json) as Record<string, string>;
    return new Map(discordIds.map((id) => [id, table[id] ?? null]));
  };

export const discordLinksFromEnv = (env: Cloudflare.Env): DiscordLinks => {
  if (env.DISCORD_LINKS_URL) {
    return httpDiscordLinks({
      url: env.DISCORD_LINKS_URL,
      clientId: env.OIDC_CLIENT_ID,
      clientSecret: env.OIDC_CLIENT_SECRET,
    });
  }
  if (env.DISCORD_LINKS_JSON) {
    return staticDiscordLinks(env.DISCORD_LINKS_JSON);
  }
  return async () => {
    throw new DiscordLinksError("discord links are not configured");
  };
};
