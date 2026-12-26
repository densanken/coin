import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { syncAccount } from "./accounts.js";
import type { LoginFlow, OidcConfig } from "./oidc.js";
import { finishLogin, startLogin } from "./oidc.js";

type AppEnv = { Bindings: Cloudflare.Env };

const LOGIN_COOKIE = "ccscoin_login";
const SESSION_COOKIE = "ccscoin_session";
const LOGIN_TTL_SECONDS = 10 * 60;
export const SESSION_TTL_SECONDS = 24 * 60 * 60;

const cookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
} as const;

const oidcConfig = (env: Cloudflare.Env): OidcConfig => ({
  issuer: env.OIDC_ISSUER,
  clientId: env.OIDC_CLIENT_ID,
  clientSecret: env.OIDC_CLIENT_SECRET,
  redirectUri: env.OIDC_REDIRECT_URI,
});

const now = () => Math.floor(Date.now() / 1000);

export const getSessionUserId = async (
  c: Context<AppEnv>
): Promise<string | undefined> => {
  const value = await getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE);
  if (!value) {
    return undefined;
  }
  const session = JSON.parse(value) as { userId: string; exp: number };
  return session.exp > now() ? session.userId : undefined;
};

export const auth = new Hono<AppEnv>();

auth.get("/login", async (c) => {
  const { url, flow } = await startLogin(oidcConfig(c.env));
  await setSignedCookie(
    c,
    LOGIN_COOKIE,
    JSON.stringify(flow),
    c.env.SESSION_SECRET,
    { ...cookieOptions, path: "/auth", maxAge: LOGIN_TTL_SECONDS }
  );
  return c.redirect(url);
});

auth.get("/callback", async (c) => {
  const flow = await getSignedCookie(c, c.env.SESSION_SECRET, LOGIN_COOKIE);
  deleteCookie(c, LOGIN_COOKIE, { ...cookieOptions, path: "/auth" });
  if (!flow) {
    return c.json({ error: "login_expired" }, 400);
  }
  let identity: Awaited<ReturnType<typeof finishLogin>>;
  try {
    identity = await finishLogin(
      oidcConfig(c.env),
      new URL(c.req.url).searchParams,
      JSON.parse(flow) as LoginFlow
    );
  } catch (error) {
    console.error("login failed", error);
    return c.json({ error: "login_failed" }, 400);
  }
  const userId = await syncAccount(drizzle(c.env.DB), {
    oidcSub: identity.sub,
    discordIds: identity.discordIds,
  });
  await setSignedCookie(
    c,
    SESSION_COOKIE,
    JSON.stringify({ userId, exp: now() + SESSION_TTL_SECONDS }),
    c.env.SESSION_SECRET,
    { ...cookieOptions, path: "/", maxAge: SESSION_TTL_SECONDS }
  );
  return c.redirect(c.env.WEB_URL);
});

auth.post("/logout", (c) => {
  deleteCookie(c, SESSION_COOKIE, { ...cookieOptions, path: "/" });
  return c.body(null, 204);
});
