import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "./index.js";

const ISSUER = "https://auth.test/";
const CLIENT_ID = "ccscoin-test";

const keys = await generateKeyPair("Ed25519", { extractable: true });
const publicJwk = { ...(await exportJWK(keys.publicKey)), kid: "key-1" };

type Provider = {
  sub: string;
  idToken?: (nonce: string) => Promise<string>;
};
let provider: Provider;
let tokenRequests: URLSearchParams[];

const signIdToken = (
  claims: Record<string, unknown>,
  audience: string = CLIENT_ID
) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "Ed25519", kid: "key-1" })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setSubject(provider.sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);

let lastNonce = "";

const fakeProvider = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  switch (url.pathname) {
    case "/.well-known/openid-configuration":
      return Response.json({
        authorization_endpoint: `${ISSUER}oauth/authorize`,
        token_endpoint: `${ISSUER}oauth/token`,
        jwks_uri: `${ISSUER}.well-known/jwks.json`,
      });
    case "/.well-known/jwks.json":
      return Response.json({ keys: [publicJwk] });
    case "/oauth/token": {
      const body = new URLSearchParams(init?.body as string);
      tokenRequests.push(body);
      const idToken = provider.idToken
        ? await provider.idToken(lastNonce)
        : await signIdToken({ nonce: lastNonce });
      return Response.json({ access_token: "access-token", id_token: idToken });
    }
    default:
      return new Response(null, { status: 404 });
  }
};

beforeEach(() => {
  provider = { sub: crypto.randomUUID() };
  tokenRequests = [];
  vi.stubGlobal("fetch", fakeProvider);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

const login = async (params?: (state: string) => Record<string, string>) => {
  const start = await app.request("/auth/login", {}, env);
  const authorizeUrl = new URL(start.headers.get("location") ?? "");
  const state = authorizeUrl.searchParams.get("state") ?? "";
  lastNonce = authorizeUrl.searchParams.get("nonce") ?? "";
  const query = new URLSearchParams(
    params?.(state) ?? { code: "code-1", state, iss: ISSUER }
  );
  const callback = await app.request(
    `/auth/callback?${query}`,
    { headers: { cookie: cookiesOf(start) } },
    env
  );
  return { start, authorizeUrl, callback };
};

const me = (cookie: string) => app.request("/me", { headers: { cookie } }, env);

it("ログインを始めると、PKCE 付きで認可画面に移る", async () => {
  const { start, authorizeUrl } = await login();

  expect(start.status).toBe(302);
  expect(`${authorizeUrl.origin}${authorizeUrl.pathname}`).toBe(
    `${ISSUER}oauth/authorize`
  );
  expect(Object.fromEntries(authorizeUrl.searchParams)).toMatchObject({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: "https://coin.test/auth/callback",
    scope: "openid",
    code_challenge_method: "S256",
  });
  expect(start.headers.getSetCookie()[0]).toMatch(
    /^ccscoin_login=.*HttpOnly.*Secure.*SameSite=Lax/
  );
});

it("初めてログインすると口座ができ、登録ボーナスが付き、/me で口座が見える", async () => {
  const { callback } = await login();

  expect(callback.status).toBe(302);
  expect(callback.headers.get("location")).toBe("https://coin.test/");
  expect(tokenRequests[0]?.get("code")).toBe("code-1");
  expect(tokenRequests[0]?.get("code_verifier")).toBeTruthy();

  const response = await me(cookiesOf(callback));
  expect(response.status).toBe(200);
  const body = await response.json<{ id: string; balance: number }>();
  expect(body.balance).toBe(1000);
});

it("同じ人が再びログインすると同じ口座になる", async () => {
  const first = await login();
  const second = await login();

  const firstMe = await (await me(cookiesOf(first.callback))).json<{
    id: string;
  }>();
  const secondMe = await (await me(cookiesOf(second.callback))).json<{
    id: string;
  }>();
  expect(secondMe.id).toBe(firstMe.id);
  expect(
    (
      await (
        await me(cookiesOf(second.callback))
      ).json<{
        balance: number;
      }>()
    ).balance
  ).toBe(1000);
});

it.each([
  ["state が違う", () => ({ code: "code-1", state: "other", iss: ISSUER })],
  [
    "iss が違う",
    (state: string) => ({ code: "code-1", state, iss: "https://evil.test/" }),
  ],
  [
    "認可サーバーがエラーを返した",
    (state: string) => ({ error: "access_denied", state, iss: ISSUER }),
  ],
])("%s ときはログインさせない", async (_, params) => {
  const { callback } = await login(params);

  expect(callback.status).toBe(400);
  expect(await callback.json()).toEqual({ error: "login_failed" });
  expect(cookiesOf(callback)).not.toContain("ccscoin_session=");
});

it.each([
  ["nonce が違う", () => signIdToken({ nonce: "other" })],
  [
    "別の鍵で署名されている",
    async (nonce: string) =>
      new SignJWT({ nonce })
        .setProtectedHeader({ alg: "Ed25519", kid: "key-1" })
        .setIssuer(ISSUER)
        .setAudience(CLIENT_ID)
        .setSubject(provider.sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign((await generateKeyPair("Ed25519")).privateKey),
  ],
  [
    "宛先（aud）が違う",
    (nonce: string) => signIdToken({ nonce }, "other-client"),
  ],
])("ID トークンの %s ときはログインさせない", async (_, idToken) => {
  provider.idToken = idToken;

  const { callback } = await login();

  expect(callback.status).toBe(400);
  expect(cookiesOf(callback)).not.toContain("ccscoin_session=");
});

it("ログインを始めていない（Cookie がない）ときは戻ってきても受け付けない", async () => {
  const response = await app.request(
    `/auth/callback?code=code-1&state=x&iss=${encodeURIComponent(ISSUER)}`,
    {},
    env
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "login_expired" });
  expect(tokenRequests).toHaveLength(0);
});

it("ログインしていない、または Cookie が書き換えられていると /me は 401", async () => {
  const { callback } = await login();
  const tampered = cookiesOf(callback).replace(
    /ccscoin_session=[^.]*/,
    `ccscoin_session=${encodeURIComponent(JSON.stringify({ userId: "someone", exp: 9_999_999_999 }))}`
  );

  expect((await me("")).status).toBe(401);
  expect((await me(tampered)).status).toBe(401);
});

it("ログアウトするとセッションの Cookie を消す", async () => {
  const response = await app.request(
    "/auth/logout",
    { method: "POST", headers: { origin: "https://coin.test" } },
    env
  );

  expect(response.status).toBe(204);
  expect(response.headers.getSetCookie()[0]).toMatch(
    /^ccscoin_session=;.*Max-Age=0/
  );
});

it.each([
  ["Origin がない", {}],
  ["Origin が別のサイト", { origin: "https://evil.test" }],
])("%s ログアウトは断る", async (_, headers) => {
  const response = await app.request(
    "/auth/logout",
    { method: "POST", headers },
    env
  );

  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
});
