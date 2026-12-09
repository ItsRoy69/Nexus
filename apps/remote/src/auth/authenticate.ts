// Authentication (who is calling, and for which site) kept apart from authorisation (what they
// may do, decided by the orchestrator and panel) and from execution (the fleet).
//   Forge:   Authorization: Bearer <FIT>, plus x-forge-oauth-user / x-forge-oauth-system.
//   Test:    Authorization: Bearer nexus-test.… — only with NEXUS_TEST_MODE=1 (never production).
// The site and the acting account come only from here, never from a request body.
import { type AccountType, NexusError } from "@nexus/contracts";
import { verifyTestToken } from "@nexus/contracts/crypto";
import type { FitVerifier } from "./fit.js";
import type { IdentityProvider } from "./identity.js";

export interface Actor {
  accountId: string;
  accountType: AccountType;
  displayName?: string;
}

/** Request-scoped Forge tokens. Never stored, logged or cached; dropped when the request ends. */
export interface RequestTokens {
  apiBaseUrl: string | null;
  userToken: string | null;
  systemToken: string | null;
}

export interface AuthContext {
  readonly siteId: string;
  readonly mode: "forge" | "test";
  readonly tokens: RequestTokens;
  /** The verified calling account, or null for app-only calls (triggers). */
  actor(): Promise<Actor | null>;
  requireActor(): Promise<Actor>;
  isAdmin(): Promise<boolean>;
}

export interface Authenticator {
  authenticate(headers: Record<string, string | string[] | undefined>): Promise<AuthContext>;
}

export interface AuthenticatorOptions {
  testMode: boolean;
  testTokenSecret: string | null;
  fit: FitVerifier | null;
  identity: IdentityProvider;
  now?: () => number;
}

const header = (h: Record<string, string | string[] | undefined>, name: string): string | null => {
  const v = h[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" && s.length > 0 ? s : null;
};

export function bearer(h: Record<string, string | string[] | undefined>): string | null {
  const v = header(h, "authorization");
  if (!v) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(v);
  return m ? (m[1] ?? null) : null;
}

const memo = <T>(fn: () => Promise<T>): (() => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => {
    p ??= fn();
    return p;
  };
};

export function createAuthenticator(opts: AuthenticatorOptions): Authenticator {
  const now = opts.now ?? Date.now;
  return {
    async authenticate(headers) {
      const token = bearer(headers);
      if (!token) throw new NexusError("UNAUTHENTICATED", "A bearer token is required");

      if (token.startsWith("nexus-test.")) {
        if (!opts.testMode || !opts.testTokenSecret) {
          throw new NexusError("UNAUTHENTICATED", "Test tokens are refused outside test mode");
        }
        const claims = verifyTestToken(opts.testTokenSecret, token, now());
        if (!claims) throw new NexusError("UNAUTHENTICATED", "The test token is not valid");
        const actor: Actor = { accountId: claims.accountId, accountType: claims.accountType };
        return {
          siteId: claims.siteId,
          mode: "test",
          tokens: { apiBaseUrl: null, userToken: null, systemToken: null },
          actor: async () => actor,
          requireActor: async () => actor,
          isAdmin: async () => claims.admin === true,
        };
      }

      if (!opts.fit) {
        throw new NexusError("UNAUTHENTICATED", "Forge tokens can't be verified: no app ID is set");
      }
      const fit = await opts.fit.verify(token);
      const tokens: RequestTokens = {
        apiBaseUrl: fit.apiBaseUrl,
        userToken: header(headers, "x-forge-oauth-user"),
        systemToken: header(headers, "x-forge-oauth-system"),
      };
      const actor = memo(async (): Promise<Actor | null> => {
        if (tokens.userToken && tokens.apiBaseUrl) {
          const me = await opts.identity.myself(tokens.apiBaseUrl, tokens.userToken);
          if (fit.principal && fit.principal !== me.accountId) {
            throw new NexusError("UNAUTHENTICATED", "The user token and the Forge token disagree");
          }
          return me;
        }
        return fit.principal ? { accountId: fit.principal, accountType: "unknown" } : null;
      });
      const isAdmin = memo(async () => {
        if (!tokens.userToken || !tokens.apiBaseUrl) return false;
        return opts.identity.isJiraAdmin(tokens.apiBaseUrl, tokens.userToken);
      });
      return {
        siteId: fit.siteId,
        mode: "forge",
        tokens,
        actor,
        requireActor: async () => {
          const a = await actor();
          if (!a)
            throw new NexusError("UNAUTHENTICATED", "This call needs a signed-in Atlassian user");
          return a;
        },
        isAdmin,
      };
    },
  };
}
