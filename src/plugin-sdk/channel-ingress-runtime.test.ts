import { describe, expect, it, vi } from "vitest";
import { createInboundDebouncer } from "../auto-reply/inbound-debounce.js";
import {
  fanInChannelIngressLifecycles,
  meetsIdentifierAuthentication,
  resolveChannelMessageIngress,
  type ChannelIngressIdentityDescriptor,
  type IdentifierAuthentication,
  type ResolveChannelMessageIngressParams,
} from "./channel-ingress-runtime.js";

type FanInLifecycle = NonNullable<Parameters<typeof fanInChannelIngressLifecycles>[0][number]>;

function createLifecycle() {
  return {
    abortSignal: new AbortController().signal,
    onAdopted: vi.fn(async () => {}),
    onDeferred: vi.fn(),
    onAdoptionFinalizing: vi.fn(),
    onAbandoned: vi.fn(async () => {}),
  };
}

function createCancellableLifecycle() {
  return {
    ...createLifecycle(),
    onFailed: vi.fn<NonNullable<FanInLifecycle["onFailed"]>>(async () => {}),
    onCancelled: vi.fn(async () => {}),
  };
}

const identity = {
  primary: { normalize: (value) => value.trim().toLowerCase(), sensitivity: "pii" },
} satisfies ChannelIngressIdentityDescriptor;
const command = { useAccessGroups: true, allowTextCommands: true, hasControlCommand: true };
const normalize = (value: string) => value.trim().toLowerCase();
const normalizeUser = (value: string) => normalize(value).replace(/^users\//, "");

async function resolve(input: Partial<ResolveChannelMessageIngressParams> = {}) {
  return await resolveChannelMessageIngress({
    channelId: "runtime-test",
    accountId: "default",
    identity,
    subject: { stableId: "owner" },
    conversation: { kind: "direct", id: "dm-1" },
    event: { kind: "message", authMode: "inbound", mayPair: true },
    policy: { dmPolicy: "allowlist", groupPolicy: "disabled", ...input.policy },
    allowFrom: ["owner"],
    ...input,
  });
}

describe("plugin-sdk/channel-ingress-runtime", () => {
  it("compares typed identifier claims through the public SDK", () => {
    const minimum: IdentifierAuthentication = "asserted";
    const subject = {
      email: "verified",
      displayName: "mutable",
    } satisfies NonNullable<ResolveChannelMessageIngressParams["subject"]["authentication"]>;

    expect(meetsIdentifierAuthentication(subject.email, minimum)).toBe(true);
    expect(meetsIdentifierAuthentication(subject.displayName, minimum)).toBe(false);
  });

  it("fans one logical turn lifecycle across every durable claim", async () => {
    const first = { ...createCancellableLifecycle(), deferredHeartbeatIntervalMs: 3_000 };
    const second = { ...createCancellableLifecycle(), deferredHeartbeatIntervalMs: 1_000 };
    const cancellation = fanInChannelIngressLifecycles([first, second]);
    await cancellation.lifecycle?.onCancelled?.();
    const combined = fanInChannelIngressLifecycles([undefined, first, second]);

    expect(combined.lifecycle?.deferredHeartbeatIntervalMs).toBe(1_000);

    combined.lifecycle?.onAdoptionFinalizing();
    await combined.lifecycle?.onAdopted();
    await combined.settle();

    for (const source of [first, second]) {
      expect(source.onAdoptionFinalizing).toHaveBeenCalledOnce();
      expect(source.onAdopted).toHaveBeenCalledOnce();
      expect(source.onAbandoned).not.toHaveBeenCalled();
      expect(source.onCancelled).toHaveBeenCalledOnce();
    }
  });

  it("protects retries only after an earlier claim in the same batch was adopted", async () => {
    const first = createLifecycle();
    const next = createLifecycle();
    const last = createLifecycle();
    const nested = fanInChannelIngressLifecycles([next, last]);
    await fanInChannelIngressLifecycles([first, nested.lifecycle]).settle();

    expect(first.onAdopted).toHaveBeenCalledWith(undefined);
    expect(next.onAdopted).toHaveBeenCalledWith({ priorClaimAdopted: true });
    expect(last.onAdopted).toHaveBeenCalledWith({ priorClaimAdopted: true });
  });

  it("keeps deferred batches cancellable until adoption starts", async () => {
    const stop = new AbortController();
    const sources = [
      createLifecycle(),
      {
        ...createLifecycle(),
        abortSignal: stop.signal,
        assertDispatchable: () => stop.signal.throwIfAborted(),
      },
    ];
    const { lifecycle } = fanInChannelIngressLifecycles(sources);
    lifecycle?.onDeferred();
    lifecycle?.onAdoptionFinalizing();
    const reason = new Error("watch stopped");
    stop.abort(reason);
    expect(lifecycle?.abortSignal.reason).toBe(reason);
    expect(() => lifecycle?.assertDispatchable?.()).toThrow(reason);

    // A transport can settle a completed side effect after its watch stopped.
    const late = fanInChannelIngressLifecycles(sources);
    await late.settle();
    expect(late.lifecycle?.abortSignal.reason).toBe(reason);
    for (const source of sources) {
      expect(source.onAdopted).toHaveBeenCalledOnce();
    }
  });

  it("reports a deferred dispatch refusal to every claim on retirement", async () => {
    const stopped = AbortSignal.abort(new Error("watch stopped"));
    const sources = [
      {
        ...createCancellableLifecycle(),
        abortSignal: stopped,
        assertDispatchable: () => stopped.throwIfAborted(),
      },
      createCancellableLifecycle(),
    ];
    const { lifecycle } = fanInChannelIngressLifecycles(sources);
    lifecycle?.onDeferred();
    expect(() => lifecycle?.assertDispatchable?.()).toThrow(stopped.reason);
    await lifecycle?.onAbandoned();
    await lifecycle?.onAbandoned();
    for (const source of sources) {
      expect(source.onFailed).toHaveBeenCalledExactlyOnceWith(stopped.reason);
      expect(source.onCancelled).not.toHaveBeenCalled();
      expect(source.onAbandoned).not.toHaveBeenCalled();
      expect(source.onAdopted).not.toHaveBeenCalled();
    }
  });

  it("stops forwarding claim cancellation after a failed release", async () => {
    const stop = new AbortController();
    const source = {
      ...createLifecycle(),
      abortSignal: stop.signal,
      onAbandoned: async () => {
        throw new Error("release failed");
      },
    };
    const batch = fanInChannelIngressLifecycles([createLifecycle(), source]);

    await expect(batch.abandon()).rejects.toThrow("release failed");
    stop.abort();
    expect(batch.lifecycle?.abortSignal.aborted).toBe(false);
  });

  it("settles or abandons claims that no reply lane adopted", async () => {
    const lifecycle = { ...createLifecycle(), onFailed: vi.fn(async () => {}) };

    await fanInChannelIngressLifecycles([lifecycle]).settle();
    await fanInChannelIngressLifecycles([lifecycle]).abandon();

    expect(lifecycle.onAdopted).toHaveBeenCalledOnce();
    expect(lifecycle.onAbandoned).toHaveBeenCalledOnce();
    expect(lifecycle.onFailed).not.toHaveBeenCalled();
    expect(fanInChannelIngressLifecycles([]).lifecycle).toBeUndefined();
  });

  it("joins failed queue drops through fan-in and debounce", async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const error = new Error("drop failed");
    const onError = vi.fn();
    const first = { ...createLifecycle(), onDropped: vi.fn().mockRejectedValue(error) };
    const second = {
      ...createLifecycle(),
      onDropped: vi.fn(() => {
        started.resolve();
        return gate.promise;
      }),
    };
    const combined = fanInChannelIngressLifecycles([first, second]);
    const debouncer = createInboundDebouncer({
      debounceMs: 0,
      buildKey: () => "room",
      onError,
      onFlush: (_items, createFlush) =>
        createFlush({
          lifecycle: combined.lifecycle,
          dispatch: async (lifecycle) => {
            await lifecycle.onDropped?.("queue-cap-old");
          },
        }),
    });

    const dropping = debouncer.enqueue({ id: "message" });
    await started.promise;
    const failuresBeforeSettlement = onError.mock.calls.length;
    gate.resolve();
    await dropping;
    await debouncer.drain();
    expect(failuresBeforeSettlement).toBe(0);
    expect(onError.mock.calls).toEqual([[error, [{ id: "message" }]]]);
    await combined.abandon();

    for (const source of [first, second]) {
      expect(source.onDropped).toHaveBeenCalledExactlyOnceWith("queue-cap-old");
      expect(source.onAbandoned).not.toHaveBeenCalled();
    }
  });

  it("cancellation-settles every source in mixed capable and legacy fan-in", async () => {
    const modern = { ...createCancellableLifecycle(), onDropped: vi.fn() };
    const legacy = { ...createLifecycle(), onFailed: vi.fn(async () => {}) };
    const combined = fanInChannelIngressLifecycles([modern, legacy]);

    expect(combined.lifecycle).not.toHaveProperty("onCancelled");
    expect(combined.lifecycle).not.toHaveProperty("onDropped");
    await combined.cancel();

    expect(modern.onAdopted).not.toHaveBeenCalled();
    expect(legacy.onAdopted).not.toHaveBeenCalled();
    expect(modern.onCancelled).toHaveBeenCalledOnce();
    expect(legacy.onAbandoned).toHaveBeenCalledOnce();
  });

  it("preserves lifecycle receivers while fanning in cancellation", async () => {
    const withReceiver = () => ({
      ...createCancellableLifecycle(),
      cancellationCount: 0,
      async onCancelled() {
        this.cancellationCount += 1;
      },
    });
    const first = withReceiver();
    const second = withReceiver();

    await fanInChannelIngressLifecycles([first, second]).lifecycle?.onCancelled?.();

    expect(first.cancellationCount).toBe(1);
    expect(second.cancellationCount).toBe(1);
  });

  it.each(["settle", "lifecycle"] as const)(
    "settles rejected adoption once through %s",
    async (surface) => {
      const failed = vi.fn<NonNullable<FanInLifecycle["onFailed"]>>(async () => {});
      const abandoned = vi.fn(async () => {});
      const legacyAbandoned = vi.fn(async () => {});
      const first = {
        ...createLifecycle(),
        onAbandoned: abandoned,
        onAdopted: async () => {
          throw new Error("adoption failed");
        },
        ...(surface === "settle" ? { onFailed: failed } : {}),
      };
      const combined = fanInChannelIngressLifecycles(
        surface === "settle"
          ? [first, { ...createLifecycle(), onAbandoned: legacyAbandoned }]
          : [first],
      );
      await expect(
        surface === "settle" ? combined.settle() : combined.lifecycle?.onAdopted(),
      ).rejects.toThrow("adoption failed");
      if (surface === "settle") {
        await combined.abandon(new Error("dispatch failed"));
        expect(failed).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: "adoption failed" }),
        );
        expect(abandoned).not.toHaveBeenCalled();
        expect(legacyAbandoned).toHaveBeenCalledOnce();
      } else {
        await combined.lifecycle?.onAbandoned();
        expect(abandoned).toHaveBeenCalledOnce();
      }
    },
  );

  it("releases the claims a rejected adoption never reached", async () => {
    const order: string[] = [];
    const lifecycleFor = (name: string, onAdopted: () => Promise<void>) => ({
      ...createLifecycle(),
      onAdopted,
      onFailed: vi.fn(async () => {
        order.push(`failed:${name}`);
      }),
      onAbandoned: vi.fn(async () => {
        order.push(`abandoned:${name}`);
      }),
    });
    const first = lifecycleFor("first", async () => {
      order.push("adopted:first");
    });
    const second = lifecycleFor("second", async () => {
      throw new Error("claim reclaimed");
    });
    const third = lifecycleFor("third", async () => {
      order.push("adopted:third");
    });
    const combined = fanInChannelIngressLifecycles([first, second, third]);

    await expect(combined.lifecycle?.onAdopted()).rejects.toThrow("claim reclaimed");
    await combined.abandon(new Error("delivery failed"));

    expect(order).toEqual(["adopted:first", "failed:second", "failed:third"]);
    expect(first.onFailed).not.toHaveBeenCalled();
    expect(first.onAbandoned).not.toHaveBeenCalled();
  });

  it("derives store allowlists, command auth, sender separation, and redaction", async () => {
    const sender = "Secret-Sender@example.test";
    const readStoreAllowFrom = vi.fn(async () => ["secret-sender@example.test"]);
    const allowed = await resolve({
      subject: { stableId: sender },
      policy: { dmPolicy: "pairing", groupPolicy: "disabled" },
      allowFrom: [],
      readStoreAllowFrom,
      command,
    });
    expect(readStoreAllowFrom).toHaveBeenCalledOnce();
    expect(allowed).toMatchObject({
      ingress: { admission: "dispatch", decision: "allow" },
      commandAccess: { authorized: true },
    });
    expect(JSON.stringify(allowed.state)).not.toContain(sender);
    expect(JSON.stringify(allowed.ingress)).not.toContain(sender);

    const blockedBeforeCommand = await resolve({
      route: { id: "route:disabled", enabled: false },
      command,
    });
    expect(blockedBeforeCommand.ingress.reasonCode).toBe("route_blocked");
    expect(blockedBeforeCommand.commandAccess.authorized).toBe(false);

    const unauthorizedCommand = await resolve({
      conversation: { kind: "group", id: "room-1" },
      event: { kind: "message", authMode: "inbound", mayPair: false },
      policy: {
        dmPolicy: "pairing",
        groupPolicy: "open",
        groupAllowFromFallbackToAllowFrom: false,
      },
      command: {
        ...command,
        groupOwnerAllowFrom: "none",
        commandGroupAllowFromFallbackToAllowFrom: false,
      },
    });
    expect(unauthorizedCommand).toMatchObject({
      ingress: { reasonCode: "control_command_unauthorized" },
      senderAccess: { decision: "allow", reasonCode: "group_policy_open" },
      commandAccess: { shouldBlockControlCommand: true },
    });
  });

  it("rethrows failed approval reads only when they would request pairing", async () => {
    const error = new Error("approval list unavailable");
    const input = {
      policy: { dmPolicy: "pairing", groupPolicy: "disabled" },
      readStoreAllowFrom: async () => {
        throw error;
      },
    } satisfies Partial<ResolveChannelMessageIngressParams>;

    await expect(resolve(input)).resolves.toMatchObject({
      ingress: { admission: "dispatch", decision: "allow" },
    });
    await expect(
      resolve({
        ...input,
        allowFrom: [],
        event: { kind: "reaction", authMode: "inbound", mayPair: false },
      }),
    ).resolves.toMatchObject({
      ingress: { decision: "block", reasonCode: "event_pairing_not_allowed" },
    });
    await expect(resolve({ ...input, allowFrom: [] })).rejects.toBe(error);
  });

  it("keeps normalized compatibility entries scoped to the intended identifier kind", async () => {
    const prefixedIdentity = {
      primary: {
        key: "user-id",
        normalizeEntry: (value) => normalizeUser(value) || null,
        normalizeSubject: normalizeUser,
      },
      aliases: [
        {
          key: "email",
          kind: "plugin:test-email",
          normalizeEntry(value) {
            const normalized = value.trim().toLowerCase();
            return normalized.startsWith("users/") || !normalized.includes("@") ? null : normalized;
          },
          normalizeSubject: normalize,
          dangerous: true,
        },
      ],
    } satisfies ChannelIngressIdentityDescriptor;

    const result = await resolveChannelMessageIngress({
      channelId: "runtime-test",
      accountId: "default",
      identity: prefixedIdentity,
      subject: { stableId: "users/123", aliases: { email: "jane@example.test" } },
      conversation: { kind: "direct", id: "dm-1" },
      event: { kind: "message", authMode: "inbound", mayPair: false },
      policy: {
        dmPolicy: "allowlist",
        groupPolicy: "disabled",
        mutableIdentifierMatching: "enabled",
      },
      allowFrom: ["users/jane@example.test"],
    });

    expect(result.senderAccess.effectiveAllowFrom).toEqual(["jane@example.test"]);
    expect(result.senderAccess.decision).toBe("block");
  });
});
