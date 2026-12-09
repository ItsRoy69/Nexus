// Polls C2 GET /panel/v1/issues/{key} every `pollAfterSec` while the panel is open (design.md:
// every 5 s), slower when NEXUS hasn't seen the work item, with backoff after failures.
import type { IssueState } from "@nexus/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { C2Client } from "../../shared/c2-client";
import { describeError, type ErrorView } from "../../viewmodels/errors";
import { backoffMs, clampPollMs, NOT_SEEN_POLL_MS } from "../../viewmodels/issue-panel";
import type { Scheduler } from "../env";

export interface IssueStateHandle {
  state: IssueState | null;
  /** True once the first load finished, whatever its result. */
  loaded: boolean;
  /** The last load failure; cleared by the next success. */
  error: ErrorView | null;
  /** Replaces the state with one an action returned (run now answers with IssueState). */
  replace(next: IssueState): void;
  /** Loads again now instead of waiting for the next poll. */
  pollNow(): void;
}

export function useIssueState(
  issueKey: string,
  client: Pick<C2Client, "getIssueState">,
  scheduler: Scheduler,
): IssueStateHandle {
  const [state, setState] = useState<IssueState | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);
  const pollRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    let stopped = false;
    let handle: unknown = null;
    let inFlight = false;
    let again = false;
    let failures = 0;

    const tick = async (): Promise<void> => {
      if (stopped) return;
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      handle = null;
      let delay: number | null = null;
      try {
        const next = await client.getIssueState(issueKey);
        if (stopped) return;
        failures = 0;
        setState(next);
        setError(null);
        delay = next ? clampPollMs(next.pollAfterSec) : NOT_SEEN_POLL_MS;
      } catch (err) {
        if (stopped) return;
        failures += 1;
        const view = describeError(err, "load");
        setError(view);
        delay = view.retryable ? backoffMs(failures) : null;
      } finally {
        inFlight = false;
      }
      setLoaded(true);
      if (again) {
        again = false;
        void tick();
        return;
      }
      if (delay !== null) handle = scheduler.setTimeout(() => void tick(), delay);
    };

    pollRef.current = () => {
      if (handle !== null) {
        scheduler.clearTimeout(handle);
        handle = null;
      }
      void tick();
    };
    void tick();

    return () => {
      stopped = true;
      if (handle !== null) scheduler.clearTimeout(handle);
      pollRef.current = () => undefined;
    };
  }, [client, issueKey, scheduler]);

  const replace = useCallback((next: IssueState) => setState(next), []);
  const pollNow = useCallback(() => pollRef.current(), []);
  return { state, loaded, error, replace, pollNow };
}
