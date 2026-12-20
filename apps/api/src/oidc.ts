import { createRemoteJWKSet, jwtVerify } from "jose";

export type OidcConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

export type LoginFlow = { state: string; nonce: string; codeVerifier: string };

export type OidcIdentity = { sub: string; discordIds: string[] };

type Metadata = {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
};

const metadataCache = new Map<string, Promise<Metadata>>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

const discover = (issuer: string): Promise<Metadata> => {
  let metadata = metadataCache.get(issuer);
  if (!metadata) {
    metadata = fetch(new URL(".well-known/openid-configuration", issuer)).then(
      async (response) => {
        if (!response.ok) {
          throw new Error(`discovery failed: ${response.status}`);
        }
        return (await response.json()) as Metadata;
      }
    );
    metadata.catch(() => metadataCache.delete(issuer));
    metadataCache.set(issuer, metadata);
  }
  return metadata;
};

const jwks = (uri: string) => {
  let keys = jwksCache.get(uri);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(uri));
    jwksCache.set(uri, keys);
  }
  return keys;
};

const base64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

export const startLogin = async (
  config: OidcConfig
): Promise<{ url: string; flow: LoginFlow }> => {
  const metadata = await discover(config.issuer);
  const flow = {
    state: randomToken(),
    nonce: randomToken(),
    codeVerifier: randomToken(),
  };
  const codeChallenge = base64Url(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(flow.codeVerifier)
    )
  );
  const url = new URL(metadata.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: "openid discord_account",
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return { url: url.toString(), flow };
};

const isDiscordAccounts = (
  value: unknown
): value is { accounts: { id: string }[] } =>
  typeof value === "object" &&
  value !== null &&
  "accounts" in value &&
  Array.isArray(value.accounts) &&
  value.accounts.every(
    (account: unknown) =>
      typeof account === "object" &&
      account !== null &&
      "id" in account &&
      typeof account.id === "string"
  );

export const finishLogin = async (
  config: OidcConfig,
  params: URLSearchParams,
  flow: LoginFlow
): Promise<OidcIdentity> => {
  if (params.get("state") !== flow.state) {
    throw new Error("state mismatch");
  }
  const error = params.get("error");
  if (error !== null) {
    throw new Error(`authorization failed: ${error}`);
  }
  // RFC 9207
  if (params.get("iss") !== config.issuer) {
    throw new Error("issuer mismatch");
  }
  const code = params.get("code");
  if (code === null) {
    throw new Error("code is missing");
  }

  const metadata = await discover(config.issuer);
  const tokenResponse = await fetch(metadata.token_endpoint, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
      code_verifier: flow.codeVerifier,
    }),
  });
  if (!tokenResponse.ok) {
    throw new Error(`token request failed: ${tokenResponse.status}`);
  }
  const token = (await tokenResponse.json()) as {
    access_token: string;
    id_token: string;
  };

  const { payload } = await jwtVerify(token.id_token, jwks(metadata.jwks_uri), {
    issuer: config.issuer,
    audience: config.clientId,
    algorithms: ["Ed25519"],
  });
  if (payload.nonce !== flow.nonce || payload.sub === undefined) {
    throw new Error("invalid id token");
  }

  const userInfoResponse = await fetch(metadata.userinfo_endpoint, {
    headers: { authorization: `Bearer ${token.access_token}` },
  });
  if (!userInfoResponse.ok) {
    throw new Error(`userinfo request failed: ${userInfoResponse.status}`);
  }
  const userInfo = (await userInfoResponse.json()) as Record<string, unknown>;
  if (userInfo.sub !== payload.sub) {
    throw new Error("userinfo subject mismatch");
  }
  const discordAccounts =
    userInfo[new URL("claims/discord_accounts", config.issuer).toString()];
  if (!isDiscordAccounts(discordAccounts)) {
    throw new Error("discord accounts are missing");
  }
  return {
    sub: payload.sub,
    discordIds: discordAccounts.accounts.map((account) => account.id),
  };
};
