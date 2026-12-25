/**
 * Framework-neutral dispatch core.
 *
 * Cronvello fires a due task by POSTing to the app's dispatch URL with
 *   Authorization: Bearer <dispatchSecret, or its predecessor during a rotation window>
 *   body: { job: "<registry-key>", schedule: "<cron>", ...payload, _callback?: {...} }
 *
 * This module verifies the bearer, selects the job by key, runs its handler, and returns a
 * response. The Express/Next adapters are thin shells that translate their request/response
 * objects to/from the neutral shapes below.
 */

import type { CronvelloHooks, CronvelloJobConfig, CronvelloJobContext, CronvelloLogger, CronvelloRunSource, CronvelloRunInfo, CronvelloRunLease } from "./types.js";
import { matchDispatchSecret, parseBearer, signHmacSha256 } from "./verify.js";

export interface ResolvedJob {
  key: string;
  config: CronvelloJobConfig;
}

/** A logger that discards everything — used when the app configures none, so `ctx.logger` is always safe. */
export const NOOP_LOGGER: CronvelloLogger = {};

export interface DispatcherState {
  jobs: Map<string, ResolvedJob>;
  /**
   * Undefined for a local-only app (no hosted side, so nothing dispatches over HTTP). The
   * handler then refuses every inbound request — it never falls back to running unauthenticated.
   */
  dispatchSecret: string | undefined;
  previousDispatchSecret?: string | undefined;
  previousDispatchSecretUntil?: string | Date | undefined;
  logger: CronvelloLogger | undefined;
  hooks?: CronvelloHooks | undefined;
  acquireRun?: ((info: CronvelloRunInfo) => CronvelloRunLease) | undefined;
  /** Reject inbound bodies larger than this many bytes (default 1 MiB). */
  maxBodyBytes?: number;
}

export interface DispatchRequest {
  method: string;
  /** Value of the Authorization header, if any. */
  authorization: string | undefined;
  /** Raw request body as text. */
  rawBody: string;
  /** Lower-cased request headers. */
  headers: Record<string, string>;
  /** Abort signal for the inbound request, if the host provides one. */
  signal?: AbortSignal;
  /**
   * Optional serverless lifecycle hook (e.g. Vercel/Cloudflare `ctx.waitUntil`). When present,
   * async_callback background work is registered with it so the function stays alive until done.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface DispatchResponse {
  status: number;
  body: Record<string, unknown>;
}

/** Async-callback metadata Cronvello injects into the request body. */
interface CallbackEnvelope {
  url: string;
  runId: string;
  expectedSignatureHeader?: string;
  timeoutMs?: number;
}

export interface Dispatcher {
  handle(req: DispatchRequest): Promise<DispatchResponse>;
  /**
   * Run a job's handler in-process (no HTTP, no auth) — powers `cronvello.trigger()` and the local
   * engine. An optional `signal` is surfaced to the handler as `ctx.signal`, which the local engine
   * aborts when a run exceeds its timeout.
   */
  runLocal(key: string, payload?: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<unknown>;
}

export function createDispatcher(state: DispatcherState): Dispatcher {
  const log = state.logger ?? NOOP_LOGGER;
  const hooks = state.hooks;
  const maxBodyBytes = state.maxBodyBytes ?? 1_048_576; // 1 MiB

  /** Run the handler with lifecycle hooks + timing. Hook failures never break the run. */
  async function invokeHandler(job: ResolvedJob, ctx: CronvelloJobContext): Promise<{ durationMs: number; result: unknown }> {
    await safeHook(() => hooks?.onJobStart?.({ key: job.key, source: ctx.source, isAsync: ctx.isAsync }), log);
    const startedAt = Date.now();
    try {
      const result = await job.config.handler(ctx);
      const durationMs = Date.now() - startedAt;
      log.debug?.(`[cronvello] job '${job.key}' completed in ${durationMs}ms`);
      await safeHook(() => hooks?.onJobSuccess?.({ key: job.key, source: ctx.source, durationMs, result }), log);
      return { durationMs, result };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const error = err instanceof Error ? err : new Error(String(err));
      // With an onJobError hook the app reports the failure itself (with stack); a second error
      // line here turned one red run into two log incidents. Without a hook this stays the report.
      const line = `[cronvello] job '${job.key}' failed: ${error.message}`;
      if (hooks?.onJobError) log.debug?.(line, { error: error.message });
      else log.error?.(line, { error: error.message });
      await safeHook(() => hooks?.onJobError?.({ key: job.key, source: ctx.source, durationMs, error }), log);
      throw error;
    }
  }

  function acquireRun(info: CronvelloRunInfo): () => void {
    const lease = state.acquireRun?.(info);
    if (state.acquireRun && (!lease || typeof lease.release !== "function")) throw new Error("Invalid run admission lease");
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { lease?.release(); }
      catch (error) { log.error?.("[cronvello] run admission release failed", { error: describeError(error), job: info.key }); }
    };
  }

  function buildContext(key: string, job: ResolvedJob, req: DispatchRequest | null, body: Record<string, unknown>, isAsync: boolean, source: CronvelloRunSource, signal?: AbortSignal): CronvelloJobContext {
    return {
      key,
      schedule: typeof body["schedule"] === "string" ? (body["schedule"] as string) : (job.config.schedule ?? ""),
      payload: (job.config.payload as Record<string, unknown>) ?? {},
      body,
      headers: req?.headers ?? {},
      isAsync,
      source,
      logger: log,
      signal: req?.signal ?? signal,
    };
  }

  async function handle(req: DispatchRequest): Promise<DispatchResponse> {
    if (req.method.toUpperCase() !== "POST") {
      return resp(405, { ok: false, error: "Method not allowed" });
    }

    // 1. Authenticate: bearer must equal the dispatch secret, or its predecessor while that one's
    //    deadline is open (constant-time).
    //    No secret configured means this app has no hosted side. Refuse rather than run an
    //    unauthenticated handler — there is no token that could be correct.
    const secret = state.dispatchSecret;
    if (!secret) {
      log.error?.("[cronvello] dispatch refused: no `dispatchSecret` configured on this app");
      return resp(500, { ok: false, error: "Dispatch is not configured" });
    }
    const token = parseBearer(req.authorization);
    const matched = token
      ? matchDispatchSecret(token, {
          current: secret,
          previous: state.previousDispatchSecret,
          previousUntil: state.previousDispatchSecretUntil,
        })
      : null;
    if (!matched) {
      log.warn?.("[cronvello] dispatch rejected: bad or missing bearer token");
      return resp(401, { ok: false, error: "Unauthorized" });
    }

    // 2. Guard body size before parsing (defence against oversized/abusive payloads).
    if (byteLength(req.rawBody) > maxBodyBytes) {
      log.warn?.(`[cronvello] dispatch rejected: body exceeds ${maxBodyBytes} bytes`);
      return resp(413, { ok: false, error: "Payload too large" });
    }

    // 3. Parse the body.
    let body: Record<string, unknown>;
    try {
      const parsed = req.rawBody ? JSON.parse(req.rawBody) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return resp(400, { ok: false, error: "Body must be a JSON object" });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return resp(400, { ok: false, error: "Invalid JSON body" });
    }

    // 4. Select the job by its registry key.
    const key = typeof body["job"] === "string" ? (body["job"] as string) : null;
    if (!key) {
      return resp(400, { ok: false, error: "Missing 'job' key in body" });
    }
    const job = state.jobs.get(key);
    if (!job) {
      log.warn?.(`[cronvello] dispatch for unknown job '${key}'`);
      return resp(404, { ok: false, error: `Unknown job: ${key}` });
    }

    const callback = readCallback(body["_callback"]);
    const isAsync = callback !== null;
    const ctx = buildContext(key, job, req, body, isAsync, "dispatch");

    let release: () => void;
    try { release = acquireRun({ key, source: "dispatch", isAsync }); }
    catch {
      // Host policy is authoritative and may contain private context; do not reflect its error.
      return resp(503, { ok: false, job: key, error: "Job admission refused by host" });
    }

    // 5a. Async path — acknowledge now, run in the background, post the result back.
    if (callback) {
      // Signed with the secret Cronvello just sent: it verifies the callback with the value it
      // holds for the task, which is still the predecessor until the next sync rotates it.
      const work = runAndReportCallback(job, ctx, callback, matched, log, invokeHandler)
        .catch(error => { log.error?.("[cronvello] async run failed before callback completion", { error: describeError(error), job: key }); })
        .finally(release);
      if (req.waitUntil) req.waitUntil(work);
      else void work; // fire-and-forget on long-running hosts
      return resp(202, { ok: true, job: key, accepted: true });
    }

    // 5b. Sync path — run inline; the result IS the HTTP response Cronvello records.
    try {
      const { result } = await invokeHandler(job, ctx);
      return resp(200, { ok: true, job: key, result: result ?? null });
    } catch (err) {
      // Non-2xx → Cronvello records a failure and retries per the task's maxRetries.
      return resp(500, { ok: false, job: key, error: err instanceof Error ? err.message : String(err) });
    } finally { release(); }
  }

  async function runLocal(key: string, payload?: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<unknown> {
    const job = state.jobs.get(key);
    if (!job) throw new Error(`Unknown job '${key}'. Known: ${[...state.jobs.keys()].join(", ") || "(none)"}`);
    const body: Record<string, unknown> = { job: key, schedule: job.config.schedule, ...(payload ?? {}) };
    const ctx = buildContext(key, job, null, body, false, "local", opts?.signal);
    const release = acquireRun({ key, source: "local", isAsync: false });
    try {
      const { result } = await invokeHandler(job, ctx);
      return result;
    } finally { release(); }
  }

  return { handle, runLocal };
}

async function runAndReportCallback(
  job: ResolvedJob,
  ctx: CronvelloJobContext,
  callback: CallbackEnvelope,
  secret: string,
  log: CronvelloLogger,
  invokeHandler: (job: ResolvedJob, ctx: CronvelloJobContext) => Promise<{ durationMs: number; result: unknown }>,
): Promise<void> {
  // Cronvello's confirmation window starts at dispatch, so the handler's runtime is part of it.
  const windowStartedAt = Date.now();
  let payload: Record<string, unknown>;
  try {
    const { durationMs, result } = await invokeHandler(job, ctx);
    payload = { runId: callback.runId, success: true, durationMs, result: result ?? null };
  } catch (err) {
    payload = {
      runId: callback.runId,
      success: false,
      durationMs: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const bodyStr = JSON.stringify(payload);
  const header = callback.expectedSignatureHeader || "X-Webhook-Signature";
  let signature: string;
  try {
    signature = await signHmacSha256(bodyStr, secret);
  } catch (err) {
    log.error?.(`[cronvello] failed to deliver callback for job '${job.key}'`, { error: describeError(err) });
    return;
  }

  // A network outage must not cost a run that already succeeded: Cronvello would mark it timed
  // out after the confirmation window. Retrying is safe, the server deduplicates on runId. With
  // `timeoutMs` the retries use that window up to a safety margin, so no attempt starts after the
  // server has stopped waiting; without it the short fixed schedule applies.
  // Every caught blip is logged as a warning, so a slow decline shows up before the real outage;
  // only the final failure is an error. The target is logged without query or credentials.
  const deadline = callback.timeoutMs !== undefined
    ? windowStartedAt + callback.timeoutMs - CALLBACK_WINDOW_SAFETY_MS
    : undefined;
  const maxAttempts = deadline === undefined
    ? CALLBACK_RETRY_DELAYS_MS.length + 1
    : plannedWindowAttempts(deadline - Date.now());
  const target = describeTarget(callback.url);
  // An attempt that ended without a response (time limit, reset) may still have been booked:
  // Cronvello then answers the retry with 409 because the run is already confirmed.
  let unanswered: { attempt: number; error: string } | undefined;
  for (let attempt = 0; ; attempt++) {
    let failure: { error?: string; status?: number };
    try {
      const res = await fetch(callback.url, {
        method: "POST",
        headers: { "content-type": "application/json", [header]: signature },
        body: bodyStr,
        ...attemptSignal(),
      });
      if (res.ok) {
        if (attempt > 0) {
          log.info?.(`[cronvello] callback for job '${job.key}' delivered on attempt ${attempt + 1} of ${maxAttempts}`, {
            job: job.key, runId: callback.runId, target, attempt: attempt + 1, maxAttempts,
          });
        }
        return;
      }
      if (res.status === 409 && unanswered) {
        log.info?.(
          `[cronvello] callback for job '${job.key}' delivered: attempt ${unanswered.attempt} of ${maxAttempts} reached ${target} before it was cut off (${unanswered.error}), attempt ${attempt + 1} got HTTP 409`,
          { job: job.key, runId: callback.runId, target, attempt: attempt + 1, maxAttempts, status: 409, unansweredAttempt: unanswered.attempt },
        );
        return;
      }
      if (res.status !== 429 && res.status < 500) {
        log.warn?.(`[cronvello] callback POST for job '${job.key}' returned ${res.status}`);
        return;
      }
      failure = { status: res.status };
    } catch (err) {
      failure = { error: describeError(err) };
      unanswered = { attempt: attempt + 1, error: failure.error! };
    }
    const reason = failure.status !== undefined ? `HTTP ${failure.status}` : failure.error!;
    const delayMs = nextCallbackDelay(attempt, deadline);
    if (delayMs === null) {
      log.error?.(
        `[cronvello] failed to deliver callback for job '${job.key}' after ${attempt + 1} attempts (${reason}) to ${target}; the run will be marked timed out`,
        { ...failure, job: job.key, runId: callback.runId, target, attempts: attempt + 1 },
      );
      return;
    }
    log.warn?.(
      `[cronvello] callback for job '${job.key}' attempt ${attempt + 1} of ${maxAttempts} failed (${reason}) to ${target}, retrying in ${delayMs}ms`,
      { ...failure, job: job.key, runId: callback.runId, target, attempt: attempt + 1, maxAttempts, delayMs },
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/**
 * Wait before the attempt after `attempt`, or null when no further attempt may start. In window
 * mode the wait is cut so the last attempt starts at the deadline at the latest, never after it.
 */
function nextCallbackDelay(attempt: number, deadline: number | undefined): number | null {
  if (deadline === undefined) return CALLBACK_RETRY_DELAYS_MS[attempt] ?? null;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  return Math.min(windowDelay(attempt), remaining);
}

function windowDelay(attempt: number): number {
  return CALLBACK_WINDOW_DELAYS_MS[Math.min(attempt, CALLBACK_WINDOW_DELAYS_MS.length - 1)]!;
}

/** Attempts that fit into `budgetMs` if every attempt failed instantly; the `of m` in the logs. */
function plannedWindowAttempts(budgetMs: number): number {
  let attempts = 1;
  for (let elapsed = 0; elapsed < budgetMs; attempts++) elapsed += windowDelay(attempts - 1);
  return attempts;
}

/** A hanging connect must not eat the window: each attempt gets its own time limit. */
function attemptSignal(): { signal?: AbortSignal } {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? { signal: AbortSignal.timeout(CALLBACK_ATTEMPT_TIMEOUT_MS) }
    : {};
}

/** Origin and path of the callback URL: query, fragment and userinfo may carry credentials. */
function describeTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(invalid callback url)";
  }
}

/** Waits between callback attempts without a known window: 4 tries within ~15 s. */
const CALLBACK_RETRY_DELAYS_MS = [1_000, 4_000, 10_000];
/** Waits between callback attempts inside a known window; the last value repeats. */
const CALLBACK_WINDOW_DELAYS_MS = [1_000, 4_000, 10_000, 30_000, 60_000];
/** Time limit of a single callback POST. */
const CALLBACK_ATTEMPT_TIMEOUT_MS = 15_000;
/** No attempt starts later than this before the window ends, so a full attempt still fits. */
const CALLBACK_WINDOW_SAFETY_MS = CALLBACK_ATTEMPT_TIMEOUT_MS;

/** `fetch failed` alone hides the reason; undici puts the network code on `cause`. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  const code = cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined;
  return typeof code === "string" ? `${err.message} (${code})` : err.message;
}

/** Run a lifecycle hook, swallowing any error it throws so observability never breaks a job. */
async function safeHook(fn: () => void | Promise<void> | undefined, log: CronvelloLogger): Promise<void> {
  try {
    await fn();
  } catch (err) {
    log.warn?.(`[cronvello] a lifecycle hook threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Byte length of a UTF-8 string without allocating a Buffer when TextEncoder is available. */
function byteLength(s: string): number {
  if (!s) return 0;
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(s).length;
  return s.length;
}

function readCallback(value: unknown): CallbackEnvelope | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v["url"] !== "string" || typeof v["runId"] !== "string") return null;
  return {
    url: v["url"] as string,
    runId: v["runId"] as string,
    ...(typeof v["expectedSignatureHeader"] === "string"
      ? { expectedSignatureHeader: v["expectedSignatureHeader"] as string }
      : {}),
    ...(typeof v["timeoutMs"] === "number" ? { timeoutMs: v["timeoutMs"] as number } : {}),
  };
}

function resp(status: number, body: Record<string, unknown>): DispatchResponse {
  return { status, body };
}
