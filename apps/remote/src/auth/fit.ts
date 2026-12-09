// Forge Invocation Token (FIT) verification (docs/a2a-notes.md, design.md "Security model").
// Checks the signature against Atlassian's JWKS (cached, refetched on an unknown key ID, E10.2),
// the issuer, the audience (this app) and the expiry. The site comes only from the verified token.

import { NexusError } from "@nexus/contracts";
import { createRemoteJWKSet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";

export const FIT_ISSUER = "forge/invocation-token";
const SITE_ID = /^[A-Za-z0-9:/._-]{1,200}$/;

export interface FitClaims {
  /** app.installationId: NEXUS's siteId. */
  siteId: string;
  /** app.apiBaseUrl: where Jira REST calls for this site go. */
  apiBaseUrl: string | null;
  /** The invoking user's account ID, when Forge includes one. */
  principal: string | null;
}

export interface FitVerifier {
  verify(token: string): Promise<FitClaims>;
}

export interface FitVerifierOptions {
  appId: string;
  /** Production: Atlassian's JWKS URL. Tests pass a local key set instead. */
  jwksUrl?: string;
  keys?: JWTVerifyGetKey;
  clockToleranceSec?: number;
  now?: () => Date;
}

export function createFitVerifier(opts: FitVerifierOptions): FitVerifier {
  const keys =
    opts.keys ??
    createRemoteJWKSet(new URL(opts.jwksUrl ?? "https://invalid.local"), {
      cacheMaxAge: 10 * 60_000,
      cooldownDuration: 30_000,
      timeoutDuration: 5_000,
    });
  const audience = `ari:cloud:ecosystem::app/${opts.appId}`;
  return {
    async verify(token: string): Promise<FitClaims> {
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer: FIT_ISSUER,
          audience,
          algorithms: ["RS256", "RS384", "RS512", "ES256", "ES384"],
          clockTolerance: opts.clockToleranceSec ?? 30,
          requiredClaims: ["exp"],
          ...(opts.now ? { currentDate: opts.now() } : {}),
        }));
      } catch {
        throw new NexusError("UNAUTHENTICATED", "The Forge invocation token is not valid");
      }
      const app = (payload as { app?: Record<string, unknown> }).app;
      const siteId = typeof app?.installationId === "string" ? app.installationId : null;
      if (siteId === null || !SITE_ID.test(siteId)) {
        throw new NexusError("UNAUTHENTICATED", "The Forge invocation token names no installation");
      }
      let apiBaseUrl: string | null = null;
      if (typeof app?.apiBaseUrl === "string") {
        try {
          const u = new URL(app.apiBaseUrl);
          if (u.protocol === "https:") apiBaseUrl = app.apiBaseUrl.replace(/\/+$/, "");
        } catch {
          apiBaseUrl = null;
        }
      }
      const principal =
        typeof payload.principal === "string" && payload.principal.length > 0
          ? payload.principal
          : null;
      return { siteId, apiBaseUrl, principal };
    },
  };
}
