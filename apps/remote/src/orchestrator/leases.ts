// Request-scoped Forge tokens, lent to the work that runs while the request that brought them is
// still open (an SSE stream, a GetTask poll, a panel call). A lease ends with its request, so no
// token outlives it: nothing is stored, cached or written anywhere (design.md "Security model").
import type { RequestTokens } from "../auth/authenticate.js";

export interface Lease {
  close(): void;
}

interface Entry {
  siteId: string;
  taskId: string | null;
  tokens: RequestTokens;
  openedAt: number;
}

export class TokenLeases {
  private readonly entries = new Set<Entry>();

  /** Lends tokens until close(); call close() in a finally block or when the stream ends. */
  open(siteId: string, taskId: string | null, tokens: RequestTokens): Lease {
    if (!tokens.userToken && !tokens.systemToken) return { close: () => {} };
    const entry: Entry = { siteId, taskId, tokens, openedAt: Date.now() };
    this.entries.add(entry);
    return { close: () => this.entries.delete(entry) };
  }

  /** The newest open lease for this task with a user token (reading context as the user). */
  forTask(siteId: string, taskId: string): RequestTokens | null {
    let best: Entry | null = null;
    for (const e of this.entries) {
      if (e.siteId !== siteId || e.taskId !== taskId || !e.tokens.userToken) continue;
      if (!best || e.openedAt > best.openedAt) best = e;
    }
    return best?.tokens ?? null;
  }

  /** Any open lease for the site with a system token (posting comments as the app). */
  forSite(siteId: string): RequestTokens | null {
    let best: Entry | null = null;
    for (const e of this.entries) {
      if (e.siteId !== siteId || !e.tokens.systemToken) continue;
      if (!best || e.openedAt > best.openedAt) best = e;
    }
    return best?.tokens ?? null;
  }

  get size(): number {
    return this.entries.size;
  }
}
