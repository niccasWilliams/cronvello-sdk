/**
 * Authentication helpers for the dispatch handler.
 *
 * Inbound (Cronvello → app): a bearer token equal to the configured `dispatchSecret`, or to its
 * predecessor while a key rotation window is open.
 * We compare it in constant time to avoid leaking the secret through timing.
 *
 * Outbound (app → Cronvello, async_callback only): we sign the callback body with
 * HMAC-SHA256 (`sha256=<hex>`), matching Cronvello's callback signature format.
 */

const encoder = new TextEncoder();

/** Parse `Authorization: Bearer <token>` (scheme is case-insensitive). Returns the token or null. */
export function parseBearer(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = /^bearer\s+(.+)$/i.exec(headerValue.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Constant-time string comparison. Runs in time proportional to the longer input and never
 * short-circuits, so it does not reveal where two values diverge. No `node:crypto` dependency,
 * so it works on edge runtimes too.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

// A deadline without a time zone would mean the machine's zone, and `new Date("1")` the year 2001.
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

export interface DispatchSecrets {
  current: string | undefined;
  previous?: string | undefined;
  /** ISO 8601 with time and zone, or a Date. */
  previousUntil?: string | Date | undefined;
}

/**
 * The accepted secret that `token` equals, or null.
 *
 * Same rules as `openSecretWindow` in `@cronvello/amp-sdk/secret-window`, rebuilt here because
 * this SDK has no runtime dependencies and runs on edge runtimes: the predecessor needs a readable
 * deadline in the future, and without a current secret nothing is accepted. `now` is read on every
 * call, so the window closes in a running process. Every valid value is compared, with no early
 * exit on the first hit.
 */
export function matchDispatchSecret(token: string, secrets: DispatchSecrets, now: number = Date.now()): string | null {
  const { current } = secrets;
  if (!current?.trim()) return null;
  let match = timingSafeEqual(token, current) ? current : null;
  const previous = secrets.previous?.trim();
  if (previous && isOpen(secrets.previousUntil, now) && timingSafeEqual(token, previous)) match ??= previous;
  return match;
}

function isOpen(until: string | Date | undefined, now: number): boolean {
  const text = typeof until === "string" ? until.trim() : "";
  const end = until instanceof Date ? until.getTime() : ISO_WITH_ZONE.test(text) ? Date.parse(text) : NaN;
  return Number.isFinite(end) && end > now;
}

/**
 * HMAC-SHA256 signature in Cronvello's wire format: `sha256=<hex>`.
 * Uses WebCrypto (`crypto.subtle`), a global on Node 20+ and edge runtimes — no node:crypto.
 */
export async function signHmacSha256(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}
