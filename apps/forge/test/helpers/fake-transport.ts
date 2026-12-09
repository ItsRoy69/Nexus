// A scripted Transport: each call takes the next answer and records the request it was given.
import type { RemoteRequest, RemoteResponse, Transport } from "../../src/shared/transport";

export type Answer = RemoteResponse | Error | ((request: RemoteRequest) => RemoteResponse);

export interface FakeTransport {
  transport: Transport;
  requests: RemoteRequest[];
  /** Queues more answers. */
  push(...answers: Answer[]): void;
}

export const json = (status: number, body: unknown): RemoteResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body,
});

export const errorBody = (
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): RemoteResponse =>
  json(status, {
    error: { code, message, retryable: status === 429 || status >= 500, details },
  });

export function fakeTransport(...answers: Answer[]): FakeTransport {
  const queue = [...answers];
  const requests: RemoteRequest[] = [];
  return {
    requests,
    push: (...more) => queue.push(...more),
    transport: async (request) => {
      requests.push(request);
      const next = queue.shift();
      if (next === undefined)
        throw new Error(`No answer queued for ${request.method} ${request.path}`);
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next(request) : next;
    },
  };
}

export interface RoutedTransport {
  transport: Transport;
  requests: RemoteRequest[];
  /** Requests no route answered; tests expect this to stay empty. */
  unexpected: string[];
}

/**
 * Answers by "METHOD /path" (query string ignored). Each route's answers are used in order and
 * the last one repeats, which suits screens that load several things at once or more than once.
 */
export function routedTransport(routes: Record<string, Answer[]>): RoutedTransport {
  const queues = new Map(Object.entries(routes).map(([key, answers]) => [key, [...answers]]));
  const requests: RemoteRequest[] = [];
  const unexpected: string[] = [];
  return {
    requests,
    unexpected,
    transport: async (request) => {
      requests.push(request);
      const key = `${request.method} ${request.path.split("?")[0]}`;
      const queue = queues.get(key);
      const next = queue && queue.length > 1 ? queue.shift() : queue?.[0];
      if (next === undefined) {
        unexpected.push(key);
        throw new Error(`No route for ${key}`);
      }
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next(request) : next;
    },
  };
}
