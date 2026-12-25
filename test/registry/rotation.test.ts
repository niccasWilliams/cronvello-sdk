import { afterEach, describe, expect, it, vi } from "vitest";
import { defineCronvello } from "../../src/registry/define.js";
import { matchDispatchSecret, signHmacSha256 } from "../../src/registry/verify.js";

const CURRENT = "current-secret-0123456789abcdef";
const PREVIOUS = "previous-secret-0123456789abcde";
const NOW = Date.parse("2027-01-01T12:00:00Z");
const LATER = "2027-01-02T12:00:00Z";

const match = (token: string, over: Partial<Parameters<typeof matchDispatchSecret>[1]> = {}) =>
  matchDispatchSecret(token, { current: CURRENT, previous: PREVIOUS, previousUntil: LATER, ...over }, NOW);

const jobs = { digest: { schedule: "0 8 * * *", handler: async () => "ok" } };

const call = (token: string, extra: Record<string, unknown> = {}) => ({
  method: "POST",
  authorization: `Bearer ${token}`,
  rawBody: JSON.stringify({ job: "digest", ...extra }),
  headers: {},
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("matchDispatchSecret", () => {
  it("accepts the current and, inside the window, the previous secret", () => {
    expect(match(CURRENT)).toBe(CURRENT);
    expect(match(PREVIOUS)).toBe(PREVIOUS);
    expect(match("something-else-0123456789")).toBeNull();
  });

  it("accepts a Date and an offset as the deadline", () => {
    expect(match(PREVIOUS, { previousUntil: new Date(NOW + 1) })).toBe(PREVIOUS);
    expect(match(PREVIOUS, { previousUntil: "2027-01-01T14:00+01:00" })).toBe(PREVIOUS);
  });

  it.each([undefined, "", "  "])("refuses a predecessor without a deadline (%j)", (previousUntil) => {
    expect(match(PREVIOUS, { previousUntil })).toBeNull();
    expect(match(CURRENT, { previousUntil })).toBe(CURRENT);
  });

  it.each(["tomorrow", "1", "2027-01-02", "2027-01-02T12:00:00", "2027-13-40T99:00:00Z", new Date("nope")])(
    "refuses a predecessor with an unreadable deadline (%s)",
    (previousUntil) => {
      expect(match(PREVIOUS, { previousUntil })).toBeNull();
    },
  );

  it("refuses a predecessor once the deadline is reached", () => {
    expect(match(PREVIOUS, { previousUntil: "2027-01-01T11:59:59Z" })).toBeNull();
    expect(match(PREVIOUS, { previousUntil: new Date(NOW) })).toBeNull();
  });

  it.each([undefined, "", "   "])("accepts nothing without a current secret (%j)", (current) => {
    expect(match(PREVIOUS, { current })).toBeNull();
  });
});

describe("dispatch during a rotation window", () => {
  const app = (over: Record<string, unknown> = {}) =>
    defineCronvello({ appName: "a", jobs, dispatchSecret: CURRENT, ...over });

  it("keeps the old behaviour without the new settings", async () => {
    expect((await app().handle(call(CURRENT))).status).toBe(200);
    expect((await app().handle(call(PREVIOUS))).status).toBe(401);
  });

  it("closes the window in a running process", async () => {
    vi.useFakeTimers({ now: NOW });
    const running = app({ previousDispatchSecret: PREVIOUS, previousDispatchSecretUntil: LATER });
    expect((await running.handle(call(PREVIOUS))).status).toBe(200);
    vi.setSystemTime(Date.parse(LATER));
    expect((await running.handle(call(PREVIOUS))).status).toBe(401);
    expect((await running.handle(call(CURRENT))).status).toBe(200);
  });

  it("stays unconfigured with only a predecessor", async () => {
    const local = defineCronvello({
      appName: "a",
      jobs,
      previousDispatchSecret: PREVIOUS,
      previousDispatchSecretUntil: "2999-01-01T00:00:00Z",
    });
    expect((await local.handle(call(PREVIOUS))).status).toBe(500);
  });

  it.each([CURRENT, PREVIOUS])("signs the async callback with the secret the dispatch carried (%s)", async (secret) => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const running = app({ previousDispatchSecret: PREVIOUS, previousDispatchSecretUntil: "2999-01-01T00:00:00Z" });
    let work: Promise<unknown> | undefined;
    const res = await running.handle({
      ...call(secret, { _callback: { url: "https://cron.example/cb", runId: "r1" } }),
      waitUntil: (promise) => { work = promise; },
    });
    expect(res.status).toBe(202);
    await work;
    const init = fetchMock.mock.calls[0]![1];
    expect((init.headers as Record<string, string>)["X-Webhook-Signature"]).toBe(
      await signHmacSha256(init.body as string, secret),
    );
  });

  it("reads the window from the environment", async () => {
    const env = {
      CRONVELLO_API_KEY: "crn_live_x",
      CRONVELLO_APP_URL: "https://app.example",
      CRONVELLO_DISPATCH_SECRET: CURRENT,
      CRONVELLO_DISPATCH_SECRET_PREVIOUS: PREVIOUS,
    };
    const open = defineCronvello.fromEnv(
      { appName: "a", jobs },
      { ...env, CRONVELLO_DISPATCH_SECRET_PREVIOUS_UNTIL: "2999-01-01T00:00:00Z" },
    );
    expect((await open.handle(call(PREVIOUS))).status).toBe(200);
    const withoutDeadline = defineCronvello.fromEnv({ appName: "a", jobs }, env);
    expect((await withoutDeadline.handle(call(PREVIOUS))).status).toBe(401);
  });
});
