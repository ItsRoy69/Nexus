// Authentication: Forge Invocation Tokens against a local JWKS, test tokens only in test mode,
// the acting account from Jira's /myself, admin from Jira permissions. Fail closed everywhere.
import { NexusError } from "@nexus/contracts";
import { mintTestToken } from "@nexus/contracts/crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthenticator } from "../../../src/auth/authenticate.js";
import { createFitVerifier, FIT_ISSUER, type FitVerifier } from "../../../src/auth/fit.js";
import { createJiraIdentity, type IdentityProvider } from "../../../src/auth/identity.js";

const APP_ID = "11111111-2222-3333-4444-555555555555";
const AUD = `ari:cloud:ecosystem::app/${APP_ID}`;
const SECRET = "test-secret-0123456789abcdef";

let signKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signKey = pair.privateKey;
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  jwks = createLocalJWKSet({ keys: [jwk] });
});

async function fit(
  over: {
    iss?: string;
    aud?: string;
    expSec?: number;
    kid?: string;
    app?: Record<string, unknown> | null;
    principal?: string;
  } = {},
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const app =
    over.app === null
      ? undefined
      : (over.app ?? {
          installationId: "ari:cloud:ecosystem::installation/abc",
          apiBaseUrl: "https://api.atlassian.com/ex/jira/cloud-1",
        });
  const jwt = new SignJWT({
    ...(app ? { app } : {}),
    ...(over.principal ? { principal: over.principal } : {}),
  })
    .setProtectedHeader({ alg: "RS256", kid: over.kid ?? "k1" })
    .setIssuer(over.iss ?? FIT_ISSUER)
    .setAudience(over.aud ?? AUD)
    .setIssuedAt(nowSec - 10)
    .setExpirationTime(nowSec + (over.expSec ?? 60));
  return jwt.sign(signKey);
}

const verifier = () => createFitVerifier({ appId: APP_ID, keys: jwks, clockToleranceSec: 0 });

async function rejects(p: Promise<unknown>, code = "UNAUTHENTICATED"): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(NexusError);
  expect((err as NexusError).code).toBe(code);
}

describe("Forge Invocation Token", () => {
  it("accepts a valid token and reads the site, API base and principal", async () => {
    const claims = await verifier().verify(await fit({ principal: "acc-1" }));
    expect(claims).toEqual({
      siteId: "ari:cloud:ecosystem::installation/abc",
      apiBaseUrl: "https://api.atlassian.com/ex/jira/cloud-1",
      principal: "acc-1",
    });
  });

  it("rejects the wrong audience", async () => {
    await rejects(verifier().verify(await fit({ aud: "ari:cloud:ecosystem::app/someone-else" })));
  });

  it("rejects the wrong issuer", async () => {
    await rejects(verifier().verify(await fit({ iss: "evil" })));
  });

  it("rejects an expired token", async () => {
    await rejects(verifier().verify(await fit({ expSec: -5 })));
  });

  it("rejects an unknown key ID and a token signed by another key", async () => {
    await rejects(verifier().verify(await fit({ kid: "k2" })));
    const other = await generateKeyPair("RS256");
    const forged = await new SignJWT({ app: { installationId: "x" } })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(FIT_ISSUER)
      .setAudience(AUD)
      .setExpirationTime("1m")
      .sign(other.privateKey);
    await rejects(verifier().verify(forged));
  });

  it("rejects garbage, alg none and tokens without an installation", async () => {
    await rejects(verifier().verify("not-a-jwt"));
    const none = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({
        iss: FIT_ISSUER,
        aud: AUD,
        exp: Math.floor(Date.now() / 1000) + 60,
        app: { installationId: "x" },
      }),
    ).toString("base64url")}.`;
    await rejects(verifier().verify(none));
    await rejects(verifier().verify(await fit({ app: null })));
    await rejects(verifier().verify(await fit({ app: { installationId: "bad id with spaces" } })));
  });

  it("drops a non-https API base", async () => {
    const claims = await verifier().verify(
      await fit({ app: { installationId: "site-1", apiBaseUrl: "http://evil.example" } }),
    );
    expect(claims.apiBaseUrl).toBeNull();
  });
});

const fakeIdentity = (over: Partial<IdentityProvider> = {}): IdentityProvider => ({
  myself: vi.fn(async () => ({ accountId: "acc-1", accountType: "atlassian" as const })),
  isJiraAdmin: vi.fn(async () => true),
  ...over,
});

const fakeFit = (claims: Awaited<ReturnType<FitVerifier["verify"]>>): FitVerifier => ({
  verify: vi.fn(async () => claims),
});

describe("authenticate", () => {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const testToken = mintTestToken(SECRET, {
    siteId: "site-1",
    accountId: "acc-1",
    accountType: "atlassian",
    exp,
    admin: true,
  });

  it("requires a bearer token", async () => {
    const auth = createAuthenticator({
      testMode: true,
      testTokenSecret: SECRET,
      fit: null,
      identity: fakeIdentity(),
    });
    await rejects(auth.authenticate({}));
    await rejects(auth.authenticate({ authorization: "Basic abc" }));
  });

  it("refuses test tokens outside test mode", async () => {
    const auth = createAuthenticator({
      testMode: false,
      testTokenSecret: SECRET,
      fit: fakeFit({ siteId: "x", apiBaseUrl: null, principal: null }),
      identity: fakeIdentity(),
    });
    await rejects(auth.authenticate({ authorization: `Bearer ${testToken}` }));
  });

  it("accepts a valid test token in test mode and takes site and actor from it", async () => {
    const auth = createAuthenticator({
      testMode: true,
      testTokenSecret: SECRET,
      fit: null,
      identity: fakeIdentity(),
    });
    const ctx = await auth.authenticate({ authorization: `Bearer ${testToken}` });
    expect(ctx.siteId).toBe("site-1");
    expect(ctx.mode).toBe("test");
    expect(await ctx.requireActor()).toEqual({ accountId: "acc-1", accountType: "atlassian" });
    expect(await ctx.isAdmin()).toBe(true);
  });

  it("rejects tampered, wrongly signed and expired test tokens", async () => {
    const auth = createAuthenticator({
      testMode: true,
      testTokenSecret: SECRET,
      fit: null,
      identity: fakeIdentity(),
    });
    const [p, body, mac] = testToken.split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({ siteId: "site-2", accountId: "acc-1", accountType: "atlassian", exp }),
    ).toString("base64url");
    await rejects(auth.authenticate({ authorization: `Bearer ${p}.${forgedBody}.${mac}` }));
    await rejects(
      auth.authenticate({
        authorization: `Bearer ${mintTestToken("another-secret-0123456789", { siteId: "site-1", accountId: "acc-1", accountType: "atlassian", exp })}`,
      }),
    );
    const old = mintTestToken(SECRET, {
      siteId: "site-1",
      accountId: "acc-1",
      accountType: "atlassian",
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    await rejects(auth.authenticate({ authorization: `Bearer ${old}` }));
    expect(body).toBeTruthy();
  });

  it("refuses Forge tokens when no app ID is configured", async () => {
    const auth = createAuthenticator({
      testMode: true,
      testTokenSecret: SECRET,
      fit: null,
      identity: fakeIdentity(),
    });
    await rejects(auth.authenticate({ authorization: "Bearer eyJhbGciOi.x.y" }));
  });

  it("reads the actor from /myself with the user token, and admin from Jira permissions", async () => {
    const identity = fakeIdentity();
    const auth = createAuthenticator({
      testMode: false,
      testTokenSecret: null,
      fit: fakeFit({
        siteId: "site-1",
        apiBaseUrl: "https://api.example/ex/jira/1",
        principal: "acc-1",
      }),
      identity,
    });
    const ctx = await auth.authenticate({
      authorization: "Bearer fit",
      "x-forge-oauth-user": "user-token",
    });
    expect(ctx.siteId).toBe("site-1");
    expect(await ctx.requireActor()).toEqual({ accountId: "acc-1", accountType: "atlassian" });
    expect(await ctx.actor()).toEqual({ accountId: "acc-1", accountType: "atlassian" });
    expect(identity.myself).toHaveBeenCalledTimes(1);
    expect(await ctx.isAdmin()).toBe(true);
  });

  it("fails closed when the user token and the Forge token name different accounts", async () => {
    const auth = createAuthenticator({
      testMode: false,
      testTokenSecret: null,
      fit: fakeFit({ siteId: "site-1", apiBaseUrl: "https://api.example", principal: "acc-other" }),
      identity: fakeIdentity(),
    });
    const ctx = await auth.authenticate({ authorization: "Bearer fit", "x-forge-oauth-user": "t" });
    await rejects(ctx.requireActor());
  });

  it("has no actor and no admin without a user token or principal", async () => {
    const auth = createAuthenticator({
      testMode: false,
      testTokenSecret: null,
      fit: fakeFit({ siteId: "site-1", apiBaseUrl: "https://api.example", principal: null }),
      identity: fakeIdentity(),
    });
    const ctx = await auth.authenticate({ authorization: "Bearer fit" });
    expect(await ctx.actor()).toBeNull();
    expect(await ctx.isAdmin()).toBe(false);
    await rejects(ctx.requireActor());
  });

  it("verifies the FIT for real end to end with a local JWKS", async () => {
    const auth = createAuthenticator({
      testMode: false,
      testTokenSecret: null,
      fit: verifier(),
      identity: fakeIdentity(),
    });
    const ctx = await auth.authenticate({ authorization: `Bearer ${await fit()}` });
    expect(ctx.siteId).toBe("ari:cloud:ecosystem::installation/abc");
    await rejects(auth.authenticate({ authorization: `Bearer ${await fit({ aud: "x" })}` }));
  });
});

describe("Jira identity", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("reads the account and caches the answer briefly", async () => {
    const fetchImpl = vi.fn(async () =>
      json(200, { accountId: "acc-1", accountType: "atlassian", displayName: "Ana" }),
    );
    const id = createJiraIdentity({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await id.myself("https://api.example", "tok")).toEqual({
      accountId: "acc-1",
      accountType: "atlassian",
      displayName: "Ana",
    });
    await id.myself("https://api.example", "tok");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example/rest/api/3/myself");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("fails closed on 401, missing account and network errors", async () => {
    await rejects(
      createJiraIdentity({
        fetchImpl: (async () => json(401, {})) as unknown as typeof fetch,
      }).myself("https://a", "t"),
    );
    await rejects(
      createJiraIdentity({
        fetchImpl: (async () => json(200, {})) as unknown as typeof fetch,
      }).myself("https://a", "t"),
    );
    await rejects(
      createJiraIdentity({
        fetchImpl: (async () => {
          throw new Error("down");
        }) as unknown as typeof fetch,
      }).myself("https://a", "t"),
      "UPSTREAM",
    );
  });

  it("is a Jira admin only with the ADMINISTER permission", async () => {
    const yes = createJiraIdentity({
      fetchImpl: (async () =>
        json(200, {
          permissions: { ADMINISTER: { havePermission: true } },
        })) as unknown as typeof fetch,
    });
    const no = createJiraIdentity({
      fetchImpl: (async () =>
        json(200, {
          permissions: { ADMINISTER: { havePermission: "true" } },
        })) as unknown as typeof fetch,
    });
    expect(await yes.isJiraAdmin("https://a", "t")).toBe(true);
    expect(await no.isJiraAdmin("https://a", "t")).toBe(false);
  });
});
