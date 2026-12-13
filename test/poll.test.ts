// POST /<hash>, the upstream poll request (#4). Core tests use the stubs; the last block
// goes through the Worker with real D1 and the local rate limiters.

import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { FetchApnsSender } from "../src/core/apns.ts";
import {
  APNS_REQUESTS_PER_POLL,
  MAX_DEVICES_PER_POLL,
  REGISTRATION_WRITE_BUDGET_PER_DAY,
} from "../src/core/limits.ts";
import { apnsPayload } from "../src/core/payload.ts";
import { fanOut } from "../src/core/poll.ts";
import type { Device } from "../src/core/ports.ts";
import { route } from "../src/core/router.ts";
import { utcDay } from "../src/core/write-budget.ts";
import { D1Storage } from "../src/cloudflare/d1-storage.ts";
import { stubContext, testKey } from "./stubs.ts";

const BASE = "https://relay.test";
const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const POLL_ID = "abcDEF123456";

function pollRequest(hash = HASH, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("x-poll-id")) headers.set("x-poll-id", POLL_ID);
  return new Request(`${BASE}/${hash}`, { method: "POST", ...init, headers });
}

function device(n: number): Device {
  return { token: n.toString(16).padStart(64, "0"), platform: "ios", env: "production" };
}

/** Registers devices `first` to `first + count - 1` for `hash`, the lowest the oldest. */
async function register(
  ctx: Pick<ReturnType<typeof stubContext>, "storage">,
  count: number,
  hash = HASH,
  first = 0,
) {
  for (let i = first; i < first + count; i++) {
    await ctx.storage.replaceRegistrations(device(i), [hash], 1_000 + i);
  }
}

describe("POST /<hash> fan-out", () => {
  it("answers 200 first, then pushes the payload to every registered device", async () => {
    const ctx = stubContext();
    await register(ctx, 3);
    await register(ctx, 1, OTHER_HASH, 100);

    const response = await route(pollRequest(), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(ctx.deferred).toHaveLength(1);

    await ctx.settle();
    expect(ctx.apns.sent).toHaveLength(3);
    for (const [, payload] of ctx.apns.sent) {
      expect(payload).toEqual(apnsPayload(HASH, POLL_ID));
    }
    expect(ctx.apns.sent.map(([d]) => d.token).sort()).toEqual(
      [0, 1, 2].map((i) => device(i).token),
    );
  });

  it("caps the fan-out at the most recently registered devices", async () => {
    const ctx = stubContext();
    await register(ctx, MAX_DEVICES_PER_POLL + 5);

    const counts = await fanOut(ctx, HASH, POLL_ID);
    expect(counts).toMatchObject({ devices: MAX_DEVICES_PER_POLL, capped: true });
    expect(ctx.apns.sent).toHaveLength(MAX_DEVICES_PER_POLL);
    const tokens = new Set(ctx.apns.sent.map(([d]) => d.token));
    for (let i = 0; i < 5; i++) expect(tokens.has(device(i).token), `oldest ${i}`).toBe(false);
  });

  // The audit's reproduction (#8): 3 real devices, then 40 made-up tokens registered later.
  it.each([
    ["dead tokens", { kind: "invalid-token" }],
    ["any other failure", { kind: "failed", status: 400, reason: "BadDeviceToken" }],
  ] as const)(
    "keeps pushing verified devices after 40 junk registrations, when APNs answers junk with %s",
    async (_label, junkResult) => {
      const ctx = stubContext();
      await register(ctx, 3);
      const real = new Set([0, 1, 2].map((i) => device(i).token));
      expect(await fanOut(ctx, HASH, POLL_ID)).toMatchObject({ sent: 3 });

      await register(ctx, MAX_DEVICES_PER_POLL, HASH, 1_000_000);
      ctx.apns.send = async (d) => {
        ctx.apns.sent.push([d, apnsPayload(HASH, POLL_ID)]);
        return real.has(d.token) ? { kind: "sent" } : junkResult;
      };
      for (let poll = 1; poll <= 2; poll++) {
        ctx.apns.sent = [];
        await fanOut(ctx, HASH, POLL_ID);
        const pushed = new Set(ctx.apns.sent.map(([d]) => d.token));
        for (const token of real) expect(pushed.has(token), `poll ${poll}`).toBe(true);
      }
    },
  );

  it("verifies a token only when APNs accepts the push, and only once", async () => {
    const ctx = stubContext();
    await register(ctx, 2);
    const marked: string[] = [];
    const mark = ctx.storage.markVerified.bind(ctx.storage);
    ctx.storage.markVerified = async (d) => {
      marked.push(d.token);
      await mark(d);
    };

    ctx.apns.result = { kind: "failed", status: 500 };
    await fanOut(ctx, HASH, POLL_ID);
    expect(marked).toEqual([]);
    expect(ctx.storage.rows.every((r) => !r.verified)).toBe(true);

    ctx.apns.result = { kind: "sent" };
    await fanOut(ctx, HASH, POLL_ID);
    await fanOut(ctx, HASH, POLL_ID);
    expect(marked.sort()).toEqual([device(0).token, device(1).token]);
    expect(ctx.storage.rows.every((r) => r.verified)).toBe(true);
    // APNs gets the device only, not the verified bit.
    expect(Object.keys(ctx.apns.sent[0]![0]).sort()).toEqual(["env", "platform", "token"]);
  });

  it("counts a push as sent even if marking it verified fails", async () => {
    const ctx = stubContext();
    await register(ctx, 1);
    ctx.storage.markVerified = async () => {
      throw new Error("D1 down");
    };
    expect(await fanOut(ctx, HASH, POLL_ID)).toMatchObject({ sent: 1, failed: 0 });
  });

  it("deletes the registrations of tokens APNs reports as dead", async () => {
    const ctx = stubContext();
    await register(ctx, 2);
    ctx.apns.result = { kind: "invalid-token" };

    const counts = await fanOut(ctx, HASH, POLL_ID);
    expect(counts).toMatchObject({ devices: 2, invalid: 2, sent: 0 });
    expect(ctx.storage.rows).toHaveLength(0);
  });

  // #13: a wrong APNS_TOPIC makes every send answer DeviceTokenNotForTopic.
  it("keeps every registration when all sends say DeviceTokenNotForTopic", async () => {
    const ctx = stubContext();
    await register(ctx, 3);
    ctx.apns.result = { kind: "invalid-token", reason: "DeviceTokenNotForTopic" };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const counts = await fanOut(ctx, HASH, POLL_ID);
      expect(counts).toMatchObject({ sent: 0, invalid: 3, notForTopic: 3, held: 3 });
      expect(ctx.storage.rows).toHaveLength(3);
      expect(ctx.storage.writes).toBe(3); // the registrations only
      expect(log.mock.calls.map((a) => a.join(" "))).toEqual([
        "poll: devices=3 capped=false sent=0 failed=0 invalid=3 notForTopic=3 held=3 refused=0",
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("deletes DeviceTokenNotForTopic tokens when another send in the fan-out got through", async () => {
    const ctx = stubContext();
    await register(ctx, 3);
    const foreign = device(2).token;
    ctx.apns.send = async (d) =>
      d.token === foreign
        ? { kind: "invalid-token", reason: "DeviceTokenNotForTopic" }
        : { kind: "sent" };

    const counts = await fanOut(ctx, HASH, POLL_ID);
    expect(counts).toMatchObject({ sent: 2, invalid: 1, notForTopic: 1, held: 0 });
    expect(ctx.storage.rows.map((r) => r.token).sort()).toEqual([device(0).token, device(1).token]);
  });

  it("deletes other dead tokens even when nothing was sent", async () => {
    const ctx = stubContext();
    await register(ctx, 2);
    ctx.apns.result = { kind: "invalid-token", reason: "BadDeviceToken" };
    expect(await fanOut(ctx, HASH, POLL_ID)).toMatchObject({ invalid: 2, held: 0 });
    expect(ctx.storage.rows).toHaveLength(0);
  });

  // #13: the device was read at the poll's start; a PUT that lands while APNs answers
  // (here, a switch to the sandbox env) is a registration APNs hasn't judged.
  it("keeps a re-registration written after the poll read the device", async () => {
    let now = 1_800_000_000;
    const ctx = { ...stubContext(), now: () => now };
    await register(ctx, 1, HASH);
    await ctx.storage.replaceRegistrations(device(0), [HASH, OTHER_HASH], 1_000);
    ctx.apns.send = async (d) => {
      now += 1;
      await ctx.storage.replaceRegistrations({ ...d, env: "sandbox" }, [HASH], now);
      return { kind: "invalid-token", reason: "BadDeviceToken" };
    };

    expect(await fanOut(ctx, HASH, POLL_ID)).toMatchObject({ invalid: 1 });
    expect(ctx.storage.rows).toEqual([
      expect.objectContaining({ token: device(0).token, hash: HASH, env: "sandbox" }),
    ]);
  });

  // #25: the PUT starts (and once took its stamp) before the poll's read, the poll looks
  // up the old row, and the PUT commits before APNs rejects the old env. Its rows must
  // survive the delete, whether the PUT started in the poll's second or an earlier one.
  it.each([
    ["an earlier second", 1],
    ["the same second", 0],
  ])("keeps a PUT that started in %s and committed after the read", async (_name, gap) => {
    const start = 1_800_000_000;
    let now = start;
    const ctx = { ...stubContext(), now: () => now };
    const old: Device = { ...device(0), env: "sandbox" };
    await ctx.storage.replaceRegistrations(old, [HASH], 1_000);

    // Hold the PUT at its first D1 read of the token's rows, after its handler has begun.
    let atRead!: () => void;
    const reached = new Promise<void>((resolve) => (atRead = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const registrationsOf = ctx.storage.registrationsOf.bind(ctx.storage);
    let held = false;
    ctx.storage.registrationsOf = async (token) => {
      if (!held) {
        held = true;
        atRead();
        await released;
      }
      return registrationsOf(token);
    };
    const body = { token: old.token, platform: "ios", env: "production", hashes: [HASH] };
    const putDone = route(
      new Request(`${BASE}/v1/registrations`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      ctx,
    );
    await reached;

    now = start + gap;
    ctx.apns.send = async (d) => {
      expect(d.env).toBe("sandbox"); // the poll read the old row
      release();
      expect((await putDone).status).toBe(204);
      return { kind: "invalid-token", reason: "BadDeviceToken" };
    };

    expect(await fanOut(ctx, HASH, POLL_ID)).toMatchObject({ invalid: 1 });
    expect(ctx.storage.rows).toEqual([
      expect.objectContaining({ token: old.token, hash: HASH, env: "production" }),
    ]);
  });

  it("keeps going when one device's push throws", async () => {
    const ctx = stubContext();
    await register(ctx, 3);
    let calls = 0;
    ctx.apns.send = async () => {
      if (calls++ === 0) throw new Error("boom");
      return { kind: "sent" };
    };
    expect(await fanOut(ctx, HASH, POLL_ID)).toMatchObject({ sent: 2, failed: 1 });
  });

  it("logs counts only, never the hash, poll ID or a token", async () => {
    const ctx = stubContext();
    await register(ctx, 2);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await fanOut(ctx, HASH, POLL_ID);
      ctx.storage.updatedAtRanges = async () => {
        throw new Error(`D1 failed for ${HASH} ${device(0).token}`);
      };
      await fanOut(ctx, HASH, POLL_ID);
      const lines = log.mock.calls.map((args) => args.join(" "));
      expect(lines).toEqual([
        "poll: devices=2 capped=false sent=2 failed=0 invalid=0 notForTopic=0 held=0 refused=0",
        "poll: error=Error",
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("does nothing but the lookup when no APNs key is configured", async () => {
    const ctx = { ...stubContext(), apns: undefined };
    await register(ctx, 1);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await fanOut(ctx, HASH, POLL_ID)).toMatchObject({ devices: 1, sent: 0 });
    } finally {
      log.mockRestore();
    }
  });
});

// The 2026-12-11 audit's two residual cases of #8 (#20). `random: () => 0` is the window
// before #20, newest first; other values move the pivot back in time.
describe("POST /<hash> capped fan-out window (#20)", () => {
  /** Pushes return `sent` for `real` tokens and a dead-token answer for the rest. */
  function apnsAnswering(ctx: ReturnType<typeof stubContext>, real: Set<string>) {
    ctx.apns.send = async (d) => {
      ctx.apns.sent.push([d, apnsPayload(HASH, POLL_ID)]);
      return real.has(d.token) ? { kind: "sent" } : { kind: "invalid-token" };
    };
  }

  async function pushedOn(ctx: ReturnType<typeof stubContext>, random: number) {
    ctx.apns.sent = [];
    ctx.random = () => random;
    const counts = await fanOut(ctx, HASH, POLL_ID);
    expect(counts).toMatchObject({ devices: MAX_DEVICES_PER_POLL, capped: true });
    return new Set(ctx.apns.sent.map(([d]) => d.token));
  }

  it("reaches a real unverified device behind 40 newer made-up tokens, with the write budget spent", async () => {
    const ctx = stubContext();
    await register(ctx, 1); // the real device, not yet verified
    await register(ctx, MAX_DEVICES_PER_POLL, HASH, 1_000_000);
    const real = device(0).token;
    apnsAnswering(ctx, new Set([real]));
    // Spent, so APNs's dead-token answers delete nothing (#10).
    ctx.storage.budget.set(utcDay(ctx.now()), REGISTRATION_WRITE_BUDGET_PER_DAY);

    // The window before #20: the junk takes every slot, and stays.
    expect((await pushedOn(ctx, 0)).has(real)).toBe(false);
    expect(ctx.storage.rows).toHaveLength(MAX_DEVICES_PER_POLL + 1);

    // A later poll's window reaches back past the junk.
    expect((await pushedOn(ctx, 0.5)).has(real)).toBe(true);
    expect(ctx.storage.rows.find((r) => r.token === real)!.verified).toBe(true);
    expect(ctx.storage.rows).toHaveLength(MAX_DEVICES_PER_POLL + 1);

    // Verified now, so it ranks ahead of the junk on every poll.
    for (const random of [0, 0.25, 0.999]) {
      expect((await pushedOn(ctx, random)).has(real), `random ${random}`).toBe(true);
    }
  });

  it("reaches an older verified device behind 40 newer verified tokens", async () => {
    const ctx = stubContext();
    await register(ctx, 1);
    await register(ctx, MAX_DEVICES_PER_POLL, HASH, 1_000_000);
    for (const r of ctx.storage.rows) r.verified = true; // real tokens: APNs accepts them all
    const victim = device(0).token;

    expect((await pushedOn(ctx, 0)).has(victim)).toBe(false);
    expect((await pushedOn(ctx, 0.5)).has(victim)).toBe(true);
  });

  it("gives every device of an overflowing group a turn as the pivot moves", async () => {
    const ctx = stubContext();
    const count = MAX_DEVICES_PER_POLL + 5;
    await register(ctx, count); // updated_at 1000 … 1044
    // All verified, so the first pushes don't lift 40 of them above the rest (#8).
    for (const r of ctx.storage.rows) r.verified = true;
    const reached = new Set<string>();
    for (let i = 0; i < count; i++) {
      for (const token of await pushedOn(ctx, i / count)) reached.add(token);
    }
    expect(reached.size).toBe(count);
  });

  it("keeps the verified devices that fit and rotates only the unverified ones", async () => {
    const ctx = stubContext();
    await register(ctx, 3);
    for (const r of ctx.storage.rows) r.verified = true;
    await register(ctx, MAX_DEVICES_PER_POLL, HASH, 100);
    const verified = [0, 1, 2].map((i) => device(i).token);
    for (const random of [0, 0.5, 0.999]) {
      const pushed = await pushedOn(ctx, random);
      for (const token of verified) expect(pushed.has(token), `random ${random}`).toBe(true);
    }
  });
});

describe("POST /<hash> APNs request budget", () => {
  async function failingSender() {
    const { pem } = await testKey();
    let requests = 0;
    const sender = new FetchApnsSender({
      credentials: { keyId: "ABC123DEFG", teamId: "8WB2PKB5YF", privateKeyPem: pem },
      topic: "ca.pickysysadmin.Pondping",
      now: () => 1_800_000_000,
      sleep: async () => {},
      fetch: async () => {
        requests++;
        return new Response(JSON.stringify({ reason: "ServiceUnavailable" }), { status: 503 });
      },
    });
    return { sender, requests: () => requests };
  }

  it("never makes more APNs requests than the budget, even if every send retries", async () => {
    const ctx = stubContext();
    await register(ctx, MAX_DEVICES_PER_POLL);
    const { sender, requests } = await failingSender();

    const counts = await fanOut({ ...ctx, apns: sender }, HASH, POLL_ID);
    expect(counts).toMatchObject({ devices: MAX_DEVICES_PER_POLL, failed: MAX_DEVICES_PER_POLL });
    expect(requests()).toBe(APNS_REQUESTS_PER_POLL);
  });

  it("gives every device its first attempt before the budget runs out", async () => {
    const ctx = stubContext();
    await register(ctx, MAX_DEVICES_PER_POLL);
    const { pem } = await testKey();
    const attempted = new Set<string>();
    const sender = new FetchApnsSender({
      credentials: { keyId: "ABC123DEFG", teamId: "8WB2PKB5YF", privateKeyPem: pem },
      topic: "ca.pickysysadmin.Pondping",
      now: () => 1_800_000_000,
      sleep: async () => {},
      fetch: async (request) => {
        attempted.add(new URL(request.url).pathname);
        return new Response("{}", { status: 500 });
      },
    });
    await fanOut({ ...ctx, apns: sender }, HASH, POLL_ID);
    expect(attempted.size).toBe(MAX_DEVICES_PER_POLL);
  });

  it("lets a small fan-out retry fully", async () => {
    const ctx = stubContext();
    await register(ctx, 2);
    const { sender, requests } = await failingSender();
    await fanOut({ ...ctx, apns: sender }, HASH, POLL_ID);
    expect(requests()).toBe(4); // two attempts each
  });

  it("stops a send without retrying when mayRetry says no", async () => {
    const { sender, requests } = await failingSender();
    const result = await sender.send(device(0), apnsPayload(HASH, POLL_ID), {
      mayRetry: () => false,
    });
    expect(result).toMatchObject({ kind: "failed", status: 503 });
    expect(requests()).toBe(1);
  });
});

describe("POST /<hash> unknown hash", () => {
  it("answers exactly as for a registered hash, and pushes nothing", async () => {
    const known = stubContext();
    await register(known, 1);
    const unknown = stubContext();

    const a = await route(pollRequest(), known);
    const b = await route(pollRequest(), unknown);
    expect(b.status).toBe(a.status);
    expect([...b.headers]).toEqual([...a.headers]);
    expect(await b.text()).toBe(await a.text());

    // The response doesn't wait for the lookup: it arrives while the lookup is blocked.
    let release!: () => void;
    let finished = false;
    const lazy = stubContext();
    lazy.storage.updatedAtRanges = async () => {
      await new Promise<void>((resolve) => (release = resolve));
      finished = true;
      return {};
    };
    const response = await route(pollRequest(), lazy);
    expect(response.status).toBe(200);
    expect(finished).toBe(false);
    release();
    await lazy.settle();
    expect(finished).toBe(true);
    expect(lazy.apns.sent).toHaveLength(0);
  });
});

describe("POST /<hash> rate limiting", () => {
  it("checks the IP, then the (IP, hash) pair, before any push", async () => {
    const ctx = stubContext();
    await route(pollRequest(), ctx);
    expect(ctx.rateLimiter.calls).toEqual([
      ["poll-ip", "192.0.2.1"],
      ["poll-hash", `192.0.2.1 ${HASH}`],
    ]);
  });

  it("uses up no hash budget on a request with a bad X-Poll-ID (#9)", async () => {
    const ctx = stubContext();
    const response = await route(pollRequest(HASH, { headers: { "x-poll-id": "bad" } }), ctx);
    expect(response.status).toBe(400);
    expect(ctx.rateLimiter.calls).toEqual([["poll-ip", "192.0.2.1"]]);
  });

  it("answers 429 with Retry-After and does no work when over a limit", async () => {
    const ctx = stubContext();
    await register(ctx, 1);
    ctx.rateLimiter.deny = true;
    const response = await route(pollRequest(HASH, { headers: { "x-poll-id": "bad" } }), ctx);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.json()).toMatchObject({ error: "rate_limited" });
    expect(ctx.deferred).toHaveLength(0);
  });

  // These tests send 60+ requests one after another through the whole Worker, with the real
  // rate limiter and D1. Vitest's 5 s default is too tight on a busy CI runner (#21), so they
  // get their own timeout; the global one stays short so other tests still fail fast.
  const WORKER_LOOP_TIMEOUT_MS = 30_000;

  async function workerPoll(hash: string, ip: string, pollId = POLL_ID): Promise<number> {
    const response = await exports.default.fetch(
      pollRequest(hash, { headers: { "x-poll-id": pollId, "cf-connecting-ip": ip } }),
    );
    await response.body?.cancel();
    return response.status;
  }

  // The local rate limiter counts in fixed windows aligned to the clock: Miniflare's
  // RateLimiterObject keys each count by floor(Date.now() / 60 s), in a Durable Object whose
  // clock a test can't fake. A loop that crosses a minute boundary sees its counts reset, so
  // an expected 429 turns into a 200 (#21). So each attempt uses fresh keys (attempt n), and
  // only an attempt that started and ended in the same minute decides the test. An attempt
  // takes seconds, so the second one can't cross a boundary too.
  async function inOneWindow(attempt: (n: number) => Promise<void>): Promise<void> {
    const minute = () => Math.floor(Date.now() / 60_000);
    for (let n = 0; ; n++) {
      const start = minute();
      let failure: unknown;
      try {
        await attempt(n);
      } catch (error) {
        failure = error;
      }
      if (minute() === start || n === 1) {
        if (failure !== undefined) throw failure;
        return;
      }
    }
  }

  it("applies the per-(IP, hash) limit through the Worker, whether or not the hash is registered", async () => {
    await inOneWindow(async (n) => {
      const hash = "c".repeat(64);
      const ip = `203.0.113.${10 + n}`;
      const statuses: number[] = [];
      // One IP, well under its own 600 per minute, so only the hash limit (60) can trip.
      for (let i = 0; i < 62; i++) statuses.push(await workerPoll(hash, ip));
      expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
      // The same IP still has a budget for other hashes.
      expect(await workerPoll("e".repeat(64), ip)).toBe(200);
    });
  }, WORKER_LOOP_TIMEOUT_MS);

  it("doesn't let one caller use up another caller's budget for a hash (#9)", async () => {
    await inOneWindow(async (n) => {
      const hash = "d".repeat(64);
      const attacker = `203.0.113.${20 + n}`;
      // The attacker sends invalid polls, then valid ones, until its own budget is gone.
      for (let i = 0; i < 60; i++) expect(await workerPoll(hash, attacker, "bad")).toBe(400);
      for (let i = 0; i < 60; i++) expect(await workerPoll(hash, attacker)).toBe(200);
      expect(await workerPoll(hash, attacker)).toBe(429);
      // The real ntfy server, on another IP, is unaffected.
      expect(await workerPoll(hash, `198.51.100.${7 + n}`)).toBe(200);
    });
  }, WORKER_LOOP_TIMEOUT_MS);

  it("still pushes for the real server while another caller is over the limit (#9)", async () => {
    const ctx = stubContext();
    await register(ctx, 1);
    const counts = new Map<string, number>();
    ctx.rateLimiter.allow = async (scope, key) => {
      const id = `${scope}|${key}`;
      counts.set(id, (counts.get(id) ?? 0) + 1);
      return counts.get(id)! <= (scope === "poll-hash" ? 60 : 600);
    };
    const from = (ip: string, pollId = POLL_ID) => {
      ctx.clientIp = ip;
      return route(pollRequest(HASH, { headers: { "x-poll-id": pollId } }), ctx);
    };

    for (let i = 0; i < 60; i++) expect((await from("203.0.113.9", "bad")).status).toBe(400);
    for (let i = 0; i < 60; i++) await from("203.0.113.9");
    expect((await from("203.0.113.9")).status).toBe(429);
    await ctx.settle();
    const before = ctx.apns.sent.length;

    expect((await from("198.51.100.7")).status).toBe(200);
    await ctx.settle();
    expect(ctx.apns.sent.length - before).toBe(1);
  });
});

describe("POST /<hash> validation", () => {
  it.each([
    ["missing", undefined],
    ["too short", "abcDEF12345"],
    ["too long", "abcDEF1234567"],
    ["not alphanumeric", "abcDEF12345-"],
  ])("rejects an X-Poll-ID that is %s", async (_label, value) => {
    const ctx = stubContext();
    const request = new Request(`${BASE}/${HASH}`, {
      method: "POST",
      headers: value === undefined ? {} : { "x-poll-id": value },
    });
    const response = await route(request, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_poll_id" });
    expect(ctx.deferred).toHaveLength(0);
  });

  it("ignores any body and extra headers, like ntfy's Authorization and User-Agent", async () => {
    const ctx = stubContext();
    await register(ctx, 1);
    const response = await route(
      pollRequest(HASH, {
        body: "x".repeat(100_000),
        headers: {
          "x-poll-id": POLL_ID,
          authorization: "Bearer tk_whatever",
          "user-agent": "ntfy/2.99.0",
          "x-future-header": "1",
          "content-type": "application/json",
        },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    await ctx.settle();
    expect(ctx.apns.sent).toHaveLength(1);
  });
});

describe("POST /<hash> through the Worker and D1", () => {
  it("answers 200 for registered and unknown hashes alike", async () => {
    const hash = "d".repeat(64);
    await new D1Storage(env.DB).replaceRegistrations(device(1), [hash], 1_800_000_000);
    for (const h of [hash, "e".repeat(64)]) {
      const response = await exports.default.fetch(
        pollRequest(h, { headers: { "x-poll-id": POLL_ID, "cf-connecting-ip": "198.51.100.7" } }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok" });
    }
  });
});
