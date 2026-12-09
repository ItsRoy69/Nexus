// Who the caller is, from the user token, as Jira sees it: GET /rest/api/3/myself (identity) and
// GET /rest/api/3/mypermissions (Jira admin). Tokens are used for this request only; the short cache
// keeps the answer keyed by a hash of the token, never the token itself.
import { createHash } from "node:crypto";
import { type AccountType, NexusError } from "@nexus/contracts";

export interface AtlassianAccount {
  accountId: string;
  accountType: AccountType;
  displayName?: string;
}

export interface IdentityProvider {
  myself(apiBaseUrl: string, userToken: string): Promise<AtlassianAccount>;
  isJiraAdmin(apiBaseUrl: string, userToken: string): Promise<boolean>;
}

export interface JiraIdentityOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
}

const ACCOUNT_TYPES: readonly AccountType[] = ["atlassian", "app", "customer", "unknown"];

export function createJiraIdentity(opts: JiraIdentityOptions = {}): IdentityProvider {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const ttl = opts.cacheTtlMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; value: unknown }>();

  const cached = async <T>(kind: string, base: string, token: string, load: () => Promise<T>) => {
    const key = createHash("sha256").update(`${kind}\n${base}\n${token}`).digest("hex");
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.value as T;
    const value = await load();
    if (cache.size > 1000) cache.clear();
    cache.set(key, { at: now(), value });
    return value;
  };

  const getJson = async (base: string, path: string, token: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new NexusError("UPSTREAM", "Jira could not be reached to verify the caller");
    }
    if (res.status === 401 || res.status === 403) {
      throw new NexusError("UNAUTHENTICATED", "Jira did not accept the user token");
    }
    if (!res.ok)
      throw new NexusError("UPSTREAM", `Jira answered ${res.status} verifying the caller`);
    return res.json();
  };

  return {
    myself: (base, token) =>
      cached("myself", base, token, async () => {
        const body = (await getJson(base, "/rest/api/3/myself", token)) as Record<string, unknown>;
        if (typeof body.accountId !== "string" || body.accountId.length === 0) {
          throw new NexusError("UNAUTHENTICATED", "Jira returned no account for the user token");
        }
        const type = ACCOUNT_TYPES.includes(body.accountType as AccountType)
          ? (body.accountType as AccountType)
          : "unknown";
        return {
          accountId: body.accountId,
          accountType: type,
          ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
        };
      }),
    isJiraAdmin: (base, token) =>
      cached("admin", base, token, async () => {
        const body = (await getJson(
          base,
          "/rest/api/3/mypermissions?permissions=ADMINISTER",
          token,
        )) as { permissions?: { ADMINISTER?: { havePermission?: unknown } } };
        return body.permissions?.ADMINISTER?.havePermission === true;
      }),
  };
}
