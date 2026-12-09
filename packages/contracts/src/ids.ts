// ULIDs with a type prefix (design.md: IDs). Isomorphic: uses Web Crypto randomness.
import { type IdPrefix, ULID_BODY } from "./common.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_RE = new RegExp(`^${ULID_BODY}$`);

let lastTime = -1;
let lastRandom: number[] = [];

function randomDigits(n: number): number[] {
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b & 31);
}

/** A monotonic ULID: IDs made in the same millisecond still sort in creation order. */
export function ulid(now: number = Date.now()): string {
  let random: number[];
  if (now === lastTime) {
    random = [...lastRandom];
    for (let i = random.length - 1; i >= 0; i--) {
      if (random[i]! < 31) {
        random[i]! += 1;
        break;
      }
      random[i] = 0;
    }
  } else {
    random = randomDigits(16);
  }
  lastTime = now;
  lastRandom = random;
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time + random.map((d) => CROCKFORD[d]).join("");
}

export function newId(prefix: IdPrefix, now?: number): string {
  return `${prefix}_${ulid(now)}`;
}

export function isId(prefix: IdPrefix, value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(`${prefix}_`) &&
    ULID_RE.test(value.slice(prefix.length + 1))
  );
}

/** A readable audit ID such as NX-7F3K-2Q, derived from a receipt hash. */
export function auditIdFromHash(hashHex: string): string {
  const n = BigInt(`0x${hashHex.slice(0, 15)}`);
  let s = "";
  let v = n;
  for (let i = 0; i < 6; i++) {
    s = CROCKFORD[Number(v % 32n)] + s;
    v /= 32n;
  }
  return `NX-${s.slice(0, 4)}-${s.slice(4, 6)}`;
}
