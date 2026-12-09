// Polling with a deadline. Scenarios wait on real state (A2A tasks, the issue panel), never sleeps.
export class TimeoutError extends Error {}
/** Thrown from a probe to stop waiting at once (the awaited state can no longer happen). */
export class Fatal extends Error {}

export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined | null | false>,
  opts: { timeoutMs: number; intervalMs?: number },
): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (err) {
      if (err instanceof Fatal) throw err;
      last = err;
    }
    if (Date.now() > deadline) {
      const why = last instanceof Error ? ` (last error: ${last.message})` : "";
      throw new TimeoutError(
        `timed out after ${Math.round(opts.timeoutMs / 1000)} s waiting for ${what}${why}`,
      );
    }
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 1000));
  }
}
