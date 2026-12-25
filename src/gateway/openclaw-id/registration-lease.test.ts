import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLeaseTransport, createRegistrationLease } from "./registration-lease.js";

type LeaseParams = Parameters<typeof createRegistrationLease>[0];
type LeasePin = NonNullable<ReturnType<LeaseParams["signer"]["pin"]>>;
type LeaseTransport = LeaseParams["transport"];
type LeaseAnswer = Awaited<ReturnType<LeaseTransport["lease"]>>;

const pin: LeasePin = { clawId: "claw-1", bindingDigest: "d".repeat(43) };
const binding = {
  clawId: pin.clawId,
  generation: "g1",
  rootPin: "r".repeat(43),
  bindingDigest: pin.bindingDigest,
};
const holder = "0f8fad5b-d9cb-469f-a165-70867728950e";

function harness(answers: Array<LeaseAnswer | Error>) {
  const requests: Array<{ op: string; holder: string | null }> = [];
  let pinned: LeasePin | null = pin;
  const transport: LeaseTransport = {
    challenge: async () => "c".repeat(43),
    async lease(_clawId, statement) {
      requests.push(JSON.parse(statement));
      const next = answers.shift() ?? new Error("unplanned lease request");
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
  };
  const lease = createRegistrationLease({
    transport,
    signer: {
      pin: () => pinned,
      sign: async (request) =>
        pinned || request.op === "release"
          ? JSON.stringify({ op: request.op, holder: request.holder })
          : null,
      matches: (current) => current === "head",
    },
    audience: "https://discovery.test",
    retryMs: 1_000,
    now: () => Date.now(),
  });
  const changes = vi.fn();
  lease.subscribe(changes);
  return { lease, requests, changes, setPin: (next: LeasePin | null) => (pinned = next) };
}

describe("registration lease", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([false, true])(
    "recognizes retirement at startup or on renewal (held: %s)",
    async (held) => {
      const grant = { status: "granted", holder, validForMs: 9_000, current: "head" } as const;
      const { lease, setPin, requests } = harness([
        ...(held ? [grant] : []),
        { status: "unlinked" },
      ]);
      lease.start();
      await vi.advanceTimersByTimeAsync(held ? 3000 : 0);
      expect(lease.current(binding)).toBeNull();
      expect(lease.status()).toEqual({ state: "unlinked", clawId: pin.clawId });
      setPin(null);
      await vi.advanceTimersByTimeAsync(1000);
      expect(lease.status()).toEqual({ state: "checking" });
      expect(requests.map(({ op }) => op)).toEqual(held ? ["acquire", "renew"] : ["acquire"]);
      await lease.stop();
    },
  );

  it("accepts only a retirement response for the requested claw from the lease endpoint", async () => {
    const lease = (body: unknown, status = 410) =>
      createLeaseTransport("https://discovery.test", async () =>
        Response.json(body, { status }),
      ).lease(pin.clawId, "statement", new AbortController().signal);
    const result = { status: "unlinked", clawId: pin.clawId };
    await expect(lease(result)).resolves.toEqual({ status: "unlinked" });
    await expect(lease({ ...result, clawId: "other" })).rejects.toThrow();
    await expect(lease({})).rejects.toThrow();
    await expect(lease(result, 404)).rejects.toThrow();
  });

  it("renews one third into Discovery’s 299-second window for a five-minute lease", async () => {
    const { lease, requests } = harness([
      { status: "granted", holder, validForMs: 299_000, current: "head" },
      { status: "granted", holder, validForMs: 299_000 },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(99_665);
    expect(requests.map((r) => r.op)).toEqual(["acquire"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests.map((r) => r.op)).toEqual(["acquire", "renew"]);
    expect(lease.status()).toMatchObject({ state: "held", remainingMs: 299_000 });
  });

  it("holds the registration only after a grant and renews before expiry", async () => {
    const { lease, requests, changes } = harness([
      { status: "granted", holder, validForMs: 9_000, current: "head" },
      { status: "granted", holder, validForMs: 9_000 },
    ]);
    expect(lease.current(binding)).toBeNull();
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = lease.current(binding);
    expect(first).toMatchObject({ run: lease.run, ...pin });
    expect(changes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(requests.map((r) => r.op)).toEqual(["acquire", "renew"]);
    expect(requests[1]?.holder).toBe(holder);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(lease.current(binding)?.instance).toBe(first?.instance);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it("stops at the local deadline when Discovery is unreachable, then reacquires", async () => {
    const unreachable = new Error("network");
    const { lease, requests, changes } = harness([
      { status: "granted", holder, validForMs: 6_000, current: "head" },
      unreachable,
      unreachable,
      unreachable,
      unreachable,
      { status: "refused" },
      {
        status: "granted",
        holder: "1f8fad5b-d9cb-469f-a165-70867728950e",
        validForMs: 6_000,
        current: "head",
      },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = lease.current(binding);
    expect(first).not.toBeNull();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(lease.current(binding)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(lease.current(binding)).toBeNull();
    expect(changes).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    const second = lease.current(binding);
    expect(second).not.toBeNull();
    expect(second?.instance).not.toBe(first?.instance);
    expect(requests.filter((r) => r.op === "acquire")).toHaveLength(3);
  });

  it("drops the registration as soon as Discovery refuses a renewal", async () => {
    const { lease, changes } = harness([
      { status: "granted", holder, validForMs: 30_000, current: "head" },
      { status: "refused" },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.current(binding)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.current(binding)).toBeNull();
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it("waits for a pin, never matches another binding and drops on a binding change", async () => {
    const { lease, requests, setPin } = harness([
      { status: "granted", holder, validForMs: 30_000, current: "head" },
    ]);
    setPin(null);
    lease.start();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(requests).toHaveLength(0);
    setPin(pin);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lease.current(binding)).not.toBeNull();
    expect(lease.current({ ...binding, bindingDigest: "e".repeat(43) })).toBeNull();
    setPin({ ...pin, bindingDigest: "e".repeat(43) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.current(binding)).toBeNull();
  });

  it("releases on stop and reports loss before release completes", async () => {
    const { lease, requests, changes } = harness([
      { status: "granted", holder, validForMs: 30_000, current: "head" },
      { status: "released" },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    await lease.stop();
    expect(lease.current(binding)).toBeNull();
    expect(changes).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.op)).toEqual(["acquire", "release"]);
    expect(lease.status()).toEqual({ state: "stopped" });
  });

  it("releases a grant whose published state differs from this run's accepted state", async () => {
    const { lease, requests, changes } = harness([
      { status: "granted", holder, validForMs: 30_000, current: "newer" },
      { status: "released" },
      { status: "granted", holder, validForMs: 30_000, current: "newer" },
      { status: "released" },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.current(binding)).toBeNull();
    expect(lease.status()).toEqual({ state: "stale" });
    expect(changes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(requests.map((r) => r.op)).toEqual(["acquire", "release"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests.map((r) => r.op)).toEqual(["acquire", "release", "acquire", "release"]);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(lease.current(binding)).toBeNull();
    await lease.stop();
  });

  it("does not treat a grant that arrives after its own deadline as held", async () => {
    let release: ((answer: LeaseAnswer) => void) | undefined;
    const lease = createRegistrationLease({
      transport: {
        challenge: async () => "c".repeat(43),
        lease: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      },
      signer: { pin: () => pin, sign: async () => "{}", matches: () => true },
      audience: "https://discovery.test",
      retryMs: 1_000,
      now: () => Date.now(),
    });
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5_000);
    release?.({ status: "granted", holder, validForMs: 4_000, current: "head" });
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.current(binding)).toBeNull();
    await lease.stop();
  });

  it("expires even when its timer fires before the deadline", async () => {
    const answers: LeaseAnswer[] = [
      { status: "granted", holder, validForMs: 2_000, current: "head" },
    ];
    let lag = 0;
    const lease = createRegistrationLease({
      transport: {
        challenge: async () => "c".repeat(43),
        lease: async () => {
          const next = answers.shift();
          if (!next) {
            throw new Error("network");
          }
          return next;
        },
      },
      signer: { pin: () => pin, sign: async () => "{}", matches: () => true },
      audience: "https://discovery.test",
      retryMs: 1_000,
      now: () => Date.now() - lag,
    });
    const changes = vi.fn();
    lease.subscribe(changes);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.current(binding)).not.toBeNull();
    lag = 1;
    await vi.advanceTimersByTimeAsync(2_000);
    lag = 0;
    await vi.advanceTimersByTimeAsync(5);
    expect(lease.current(binding)).toBeNull();
    expect(changes).toHaveBeenCalledTimes(2);
    answers.push({ status: "granted", holder, validForMs: 2_000, current: "head" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lease.current(binding)).not.toBeNull();
    await lease.stop();
  });

  it("abandons a stalled renewal at the deadline so reacquisition is not blocked", async () => {
    const ops: string[] = [];
    let stall = true;
    const lease = createRegistrationLease({
      transport: {
        challenge: async () => "c".repeat(43),
        lease: (_clawId, statement, signal) => {
          const op = JSON.parse(statement).op;
          ops.push(op);
          if (op === "renew" && stall) {
            return new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(new Error("lease request aborted")), {
                once: true,
              });
            });
          }
          return Promise.resolve({ status: "granted", holder, validForMs: 3_000, current: "head" });
        },
      },
      signer: {
        pin: () => pin,
        sign: async (request) => JSON.stringify({ op: request.op }),
        matches: () => true,
      },
      audience: "https://discovery.test",
      retryMs: 500,
      now: () => Date.now(),
    });
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = lease.current(binding);
    expect(first).not.toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lease.current(binding)).toBeNull();
    stall = false;
    await vi.advanceTimersByTimeAsync(600);
    expect(ops.slice(0, 3)).toEqual(["acquire", "renew", "acquire"]);
    expect(lease.current(binding)?.instance).not.toBe(first?.instance);
    await lease.stop();
  });

  it("still releases on stop once the pin is no longer offered for new work", async () => {
    const { lease, requests, setPin } = harness([
      { status: "granted", holder, validForMs: 30_000, current: "head" },
      { status: "released" },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    setPin(null);
    await lease.stop();
    expect(requests.map((r) => r.op)).toEqual(["acquire", "release"]);
  });

  it("renews under a fractional monotonic clock", async () => {
    let drift = 0.25;
    const ops: string[] = [];
    const changes = vi.fn();
    const lease = createRegistrationLease({
      transport: {
        challenge: async () => "c".repeat(43),
        lease: async (_clawId, statement) => {
          ops.push(JSON.parse(statement).op);
          return { status: "granted", holder, validForMs: 3_000, current: "head" };
        },
      },
      signer: {
        pin: () => pin,
        sign: async (request) => JSON.stringify({ op: request.op }),
        matches: () => true,
      },
      audience: "https://discovery.test",
      retryMs: 500,
      now: () => Date.now() + (drift += 0.37),
    });
    lease.subscribe(changes);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(ops.filter((op) => op === "renew").length).toBeGreaterThanOrEqual(5);
    expect(lease.current(binding)).not.toBeNull();
    expect(changes).toHaveBeenCalledTimes(1);
    await lease.stop();
  });

  it("distinguishes checking, held elsewhere and unreachable, and notifies each change", async () => {
    const network = new Error("network");
    const { lease, changes } = harness([
      { status: "refused" },
      network,
      { status: "granted", holder, validForMs: 3_000, current: "head" },
      network,
      network,
      network,
      network,
      network,
      network,
      network,
      network,
      { status: "refused" },
    ]);
    lease.start();
    expect(lease.status()).toEqual({ state: "checking" });
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.status()).toEqual({ state: "held_elsewhere" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lease.status()).toEqual({ state: "unreachable" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lease.status()).toMatchObject({ state: "held" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lease.status()).toEqual({ state: "unreachable" });
    expect(changes).toHaveBeenCalledTimes(4);
    await lease.stop();
  });

  it("reports held elsewhere when a renewal is refused", async () => {
    const { lease } = harness([
      { status: "granted", holder, validForMs: 30_000, current: "head" },
      { status: "refused" },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.status()).toEqual({ state: "held_elsewhere" });
    await lease.stop();
  });

  it("stays stale through refusals and lost answers until Discovery's state matches", async () => {
    const { lease, changes } = harness([
      { status: "granted", holder, validForMs: 30_000, current: "newer" },
      { status: "released" },
      new Error("timeout"),
      { status: "refused" },
      { status: "granted", holder, validForMs: 30_000, current: "head" },
    ]);
    lease.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(lease.status()).toEqual({ state: "stale" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.status()).toEqual({ state: "stale" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lease.status()).toEqual({ state: "stale" });
    expect(changes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lease.status()).toMatchObject({ state: "held" });
    expect(changes).toHaveBeenCalledTimes(2);
    await lease.stop();
  });
});
