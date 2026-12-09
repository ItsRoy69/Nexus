// In-process notifications that a task changed, sent only after the change is committed (D4:
// commit before emit). Listeners (SSE streams) re-read the task from Postgres, so a missed or
// repeated notification is harmless, and streams also poll as a fallback across instances.
type Listener = () => void;

export class TaskEvents {
  private readonly listeners = new Map<string, Set<Listener>>();

  subscribe(taskId: string, fn: Listener): () => void {
    let set = this.listeners.get(taskId);
    if (!set) {
      set = new Set();
      this.listeners.set(taskId, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(taskId);
    };
  }

  publish(taskId: string): void {
    for (const fn of this.listeners.get(taskId) ?? []) {
      try {
        fn();
      } catch {
        // a listener's failure never affects the task
      }
    }
  }
}
