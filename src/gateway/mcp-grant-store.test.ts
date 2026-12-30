import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type AdmittedRunContext,
  type PreparedAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import {
  activateMcpLoopbackClientGrantCapture as activateCapture,
  bindMcpLoopbackClientGrantAdmission as bindAdmission,
  deactivateMcpLoopbackClientGrantCapture as deactivateCapture,
  mintAttachGrant,
  mintMcpLoopbackClientGrant,
  resolveAttachGrant,
  resolveMcpLoopbackClientGrant as resolveClient,
  revokeAttachGrant,
  revokeAttachGrantsForSession,
  revokeMintedMcpLoopbackClientGrant as revokeMinted,
  revokeMcpLoopbackClientGrant as revokeClient,
  revokeMcpLoopbackClientGrantsForRuntime as revokeRuntime,
  transferMcpLoopbackClientGrant as transferClient,
  waitForMcpLoopbackClientGrantNativeToolAllowlist as waitForNativeToolAllowlist,
} from "./mcp-grant-store.js";

const T0 = 1_000_000_000_000;
const admissions: PreparedAgentRunAdmission[] = [];
const attach = (sessionKey: string, params: Partial<Parameters<typeof mintAttachGrant>[0]> = {}) =>
  mintAttachGrant({ sessionKey, nowMs: T0, ...params });
const grantParams = (token: string, captureKey: string, runtimeOwnerToken = "runtime-one") => ({
  token,
  captureKey,
  runtimeOwnerToken,
});
/** Reads the live allowlist through the authenticated resolver, as the HTTP handler does. */
const liveAllowlist = (token: string, captureKey: string) =>
  resolveClient(grantParams(token, captureKey))?.context.nativeCronCreatorToolAllowlist;
type ClientParams = Parameters<typeof mintMcpLoopbackClientGrant>[0];
function mintClient({
  context,
  ...params
}: Partial<Omit<ClientParams, "context">> & {
  context?: Partial<ClientParams["context"]>;
} = {}) {
  return mintMcpLoopbackClientGrant({
    context: { sessionKey: "agent:main:first", senderIsOwner: false, ...context },
    runtimeOwnerToken: "runtime-one",
    ...params,
  });
}

async function admitted(runId: string): Promise<AdmittedRunContext> {
  const admission = prepareAgentRunAdmission({
    cfg: {},
    facts: {
      runId,
      agentId: "main",
      ingress: { kind: "system", boundary: "mcp-grant-store-test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef(runId),
  });
  admissions.push(admission);
  return await admission.admit("gateway", `gateway-${runId}`);
}

describe("mcp-grant-store", () => {
  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    ["runtime-one", "runtime-two"].forEach(revokeRuntime);
  });

  afterEach(() => {
    for (const admission of admissions.splice(0)) {
      admission.close();
    }
    clearRuntimeConfigSnapshot();
  });

  it("requires a non-empty sessionKey", () => {
    expect(() => attach("  ")).toThrow();
  });

  it("keeps child workspace bindings inside their capture and tool-policy cache", async () => {
    const grant = mintClient({
      admittedRunContext: await admitted("child-workspaces"),
      context: { workspaceDir: "/parent", nativeCronCreatorToolAllowlist: null },
    });
    const credentials = grantParams(grant.token, "child-capture");
    const capture = activateCapture(credentials);
    if (!capture) {
      throw new Error("Missing test capture");
    }
    expect(capture.captureNativeToolAuthority(["write"])).toBe(true);
    const child = capture.prepareWorkspaceBinding()({
      workspaceDir: "/child",
      cwd: "/child/subdir",
      isCurrent: () => true,
    });
    const first = resolveClient(credentials)!.resolveWorkspace(child.binding)!;
    expect(first.context).toMatchObject({
      workspaceDir: "/child",
      cwd: "/child/subdir",
      nativeCronCreatorToolAllowlist: ["write"],
    });
    expect(resolveClient(credentials)!.resolveWorkspace(child.binding)!.row).toBe(first.row);
    expect(capture.captureNativeToolAuthority(["read"])).toBe(true);
    const narrowed = resolveClient(credentials)!.resolveWorkspace(child.binding)!;
    expect(narrowed.context.nativeCronCreatorToolAllowlist).toEqual(["read"]);
    expect(narrowed.row).not.toBe(first.row);
    expect(first.isCurrent()).toBe(false);
    expect(resolveClient(credentials)!.context.workspaceDir).toBe("/parent");
    expect(activateCapture(grantParams(grant.token, "next-capture"))).toBeTruthy();
    expect(narrowed.isCurrent()).toBe(false);
    expect(
      resolveClient(grantParams(grant.token, "next-capture"))!.resolveWorkspace(child.binding),
    ).toBeUndefined();
    expect(() =>
      capture.prepareWorkspaceBinding()({
        workspaceDir: "/late",
        cwd: "/late",
        isCurrent: () => true,
      }),
    ).toThrow("cannot bind another workspace");
  });

  it("resolves a live grant and drops it once expired (TTL)", () => {
    const g = attach("agent:main:x", { ttlMs: 1_000 });
    expect(resolveAttachGrant(g.token, T0)?.sessionKey).toBe("agent:main:x");
    expect(resolveAttachGrant(g.token, T0 + 999)?.sessionKey).toBe("agent:main:x");
    expect(resolveAttachGrant(g.token, T0 + 1_000)).toBeUndefined();
    expect(resolveAttachGrant(g.token, T0 + 1_001)).toBeUndefined();
  });

  it("binds a separate agent owner only to the canonical global session", () => {
    const global = attach("global", { agentId: " ops " });
    const scoped = attach("agent:main:telegram:1", { agentId: "ops" });

    expect(global.agentId).toBe("ops");
    expect(scoped.agentId).toBeUndefined();
  });

  it("revokes by token", () => {
    const g = attach("agent:main:x");
    expect(revokeAttachGrant(g.token)).toBe(true);
    expect(resolveAttachGrant(g.token, T0)).toBeUndefined();
    expect(revokeAttachGrant(g.token)).toBe(false);
  });

  it("revokes every attach grant for one session", () => {
    const first = attach("agent:main:first");
    const second = attach("agent:main:first");
    const other = attach("agent:main:other");

    expect(revokeAttachGrantsForSession(" agent:main:first ")).toBe(2);
    expect(resolveAttachGrant(first.token, T0)).toBeUndefined();
    expect(resolveAttachGrant(second.token, T0)).toBeUndefined();
    expect(resolveAttachGrant(other.token, T0)?.sessionKey).toBe("agent:main:other");
  });

  it("clamps TTL: default for non-positive, ceiling at 12h", () => {
    const def = attach("s");
    expect(def.expiresAtMs).toBe(T0 + 60 * 60 * 1000);
    const zero = attach("s", { ttlMs: 0 });
    expect(zero.expiresAtMs).toBe(T0 + 60 * 60 * 1000);
    const huge = attach("s", { ttlMs: 999 * 60 * 60 * 1000 });
    expect(huge.expiresAtMs).toBe(T0 + 12 * 60 * 60 * 1000);
  });

  it("binds an immutable Gateway-selected context to a loopback client grant", async () => {
    const admittedRunContext = await admitted("run-immutable-context");
    const context = {
      sessionKey: " agent:main:telegram:group:1 ",
      clientCaps: ["tool-events"],
      pinnedWidgetAuthoring: true,
      sourceReplyOnly: true,
      toolsAllow: ["message"],
      senderIsOwner: false,
    };
    const grant = mintMcpLoopbackClientGrant({
      context,
      admittedRunContext,
      runtimeOwnerToken: "runtime-one",
    });
    expect(activateCapture(grantParams(grant.token, "capture-one"))).toBeTruthy();

    context.clientCaps.push("caller-mutation");
    context.pinnedWidgetAuthoring = false;
    context.sourceReplyOnly = false;
    context.toolsAllow.push("exec");
    grant.context.clientCaps?.push("return-value-mutation");
    grant.context.pinnedWidgetAuthoring = false;
    grant.context.sourceReplyOnly = false;
    grant.context.toolsAllow?.push("write");

    const resolved = resolveClient(grantParams(grant.token, "capture-one"));
    expect(resolved?.admittedRunContext).toBe(admittedRunContext);
    expect(grant.context).not.toHaveProperty("admittedRunContext");
    expect(resolved?.context).toEqual({
      ...context,
      sessionKey: "agent:main:telegram:group:1",
      clientCaps: ["tool-events"],
      pinnedWidgetAuthoring: true,
      sourceReplyOnly: true,
      toolsAllow: ["message"],
    });
  });

  it.each([true, undefined] as const)(
    "keeps the host-owned wake steering eligibility (%s) on the resolved grant",
    async (sessionEventSteerEligible) => {
      const grant = mintClient({
        admittedRunContext: await admitted(`run-steer-${String(sessionEventSteerEligible)}`),
        ...(sessionEventSteerEligible ? { sessionEventSteerEligible } : {}),
      });
      expect(activateCapture(grantParams(grant.token, "capture-steer"))).toBeTruthy();

      const resolved = resolveClient(grantParams(grant.token, "capture-steer"));
      expect(resolved).toBeDefined();
      expect(resolved?.sessionEventSteerEligible).toBe(sessionEventSteerEligible);
      expect(grant.context).not.toHaveProperty("sessionEventSteerEligible");
    },
  );

  it.each([true, undefined] as const)(
    "keeps the turn's prompt narrowing (%s) on the resolved grant for chained wakes",
    async (sessionEventSteerNarrowed) => {
      const grant = mintClient({
        admittedRunContext: await admitted(`run-narrowed-${String(sessionEventSteerNarrowed)}`),
        ...(sessionEventSteerNarrowed ? { sessionEventSteerNarrowed } : {}),
      });
      expect(activateCapture(grantParams(grant.token, "capture-narrowed"))).toBeTruthy();

      const resolved = resolveClient(grantParams(grant.token, "capture-narrowed"));
      expect(resolved?.sessionEventSteerNarrowed).toBe(sessionEventSteerNarrowed);
      expect(grant.context).not.toHaveProperty("sessionEventSteerNarrowed");
    },
  );

  it("admits only the active capture on the grant's Gateway runtime", async () => {
    const grant = mintClient({ admittedRunContext: await admitted("run-active-capture") });
    const resolve = (runtimeOwnerToken: string, captureKey: string) =>
      resolveClient(grantParams(grant.token, captureKey, runtimeOwnerToken));
    const activate = (captureKey: string, runtimeOwnerToken = "runtime-one") =>
      activateCapture(grantParams(grant.token, captureKey, runtimeOwnerToken));
    const deactivate = (captureKey: string) =>
      deactivateCapture(grantParams(grant.token, captureKey));

    expect(resolve("runtime-one", "capture-a")).toBeUndefined();
    expect(activate("capture-a", "runtime-other")).toBe(false);
    expect(activate("capture-a")).toBeTruthy();
    expect(resolve("runtime-other", "capture-a")).toBeUndefined();
    expect(resolve("runtime-one", "capture-forged")).toBeUndefined();
    const first = resolve("runtime-one", "capture-a");
    expect(first?.captureKey).toBe("capture-a");
    expect(first?.isCurrent()).toBe(true);

    expect(activate("capture-b")).toBeTruthy();
    expect(resolve("runtime-one", "capture-a")).toBeUndefined();
    expect(first?.isCurrent()).toBe(false);
    expect(deactivate("capture-a")).toBe(false);
    const second = resolve("runtime-one", "capture-b");
    expect(second?.captureKey).toBe("capture-b");
    expect(second?.isCurrent()).toBe(true);
    expect(deactivate("capture-b")).toBe(true);
    expect(resolve("runtime-one", "capture-b")).toBeUndefined();
    expect(second?.isCurrent()).toBe(false);
  });

  it("replaces native authority only from the current observed capture", async () => {
    const grant = mintClient({
      context: { nativeCronCreatorToolAllowlist: ["read", "exec"] },
      admittedRunContext: await admitted("run-native-authority"),
    });
    const params = grantParams(grant.token, "capture-native");
    const capture = activateCapture(params);
    if (!capture) {
      throw new Error("expected an active native capture");
    }
    const pending = resolveClient(params);
    expect(pending?.context.nativeCronCreatorToolAllowlist).toBeNull();
    const observed = ["read"];
    expect(capture.captureNativeToolAuthority(observed)).toBe(true);
    observed.push("exec");
    expect(pending?.isCurrent()).toBe(false);
    expect(resolveClient(params)?.context.nativeCronCreatorToolAllowlist).toEqual(["read"]);

    expect(capture.captureNativeToolAuthority([])).toBe(true);
    expect(resolveClient(params)?.context.nativeCronCreatorToolAllowlist).toEqual([]);
    expect(activateCapture(params)).toBeTruthy();
    expect(resolveClient(params)?.context.nativeCronCreatorToolAllowlist).toBeNull();
    expect(capture.captureNativeToolAuthority(["exec"])).toBe(false);
  });

  it.each([
    "rebind",
    "close",
    "source-abort",
    "caller-revocation",
    "capture-abort",
    "revoke-during-assertion",
  ] as const)("rejects a retained native capture after %s", async (invalidation) => {
    const admittedRunContext = await admitted("run-stale-native");
    const sourceController = new AbortController();
    const captureController = new AbortController();
    let callerCurrent = true;
    let revokeDuringAssertion = false;
    const grant = mintClient({
      context: { nativeCronCreatorToolAllowlist: [] },
      admittedRunContext,
      abortSignal: sourceController.signal,
      assertCurrent: () => {
        if (!callerCurrent) {
          throw new Error("caller revoked");
        }
        if (revokeDuringAssertion) {
          revokeClient(grant.token);
        }
      },
    });
    const params = grantParams(grant.token, "capture-stale-native");
    const capture = activateCapture({
      ...params,
      assertCurrent: () => captureController.signal.throwIfAborted(),
    });
    if (!capture) {
      throw new Error("expected an active native capture");
    }
    expect(capture.captureNativeToolAuthority(["read"])).toBe(true);
    const retained = resolveClient(params);
    expect(retained?.isCurrent()).toBe(true);
    const invalidate = {
      rebind: () => bindAdmission({ ...params, admittedRunContext }),
      close: () => admissions.at(-1)?.close(),
      "source-abort": () => sourceController.abort(),
      "caller-revocation": () => {
        callerCurrent = false;
      },
      "capture-abort": () => captureController.abort(),
      "revoke-during-assertion": () => {
        revokeDuringAssertion = true;
      },
    };
    invalidate[invalidation]();
    expect(retained?.isCurrent()).toBe(false);
    expect(capture.captureNativeToolAuthority(["exec"])).toBe(false);
    expect(capture.captureNativeToolAuthority(null)).toBe(false);
    expect(resolveClient(params)?.context.nativeCronCreatorToolAllowlist).toEqual(
      invalidation === "rebind" ? ["read"] : undefined,
    );
  });

  it("binds one exact late admission and rejects replacement authority", async () => {
    const grant = mintClient();
    const bind = async () =>
      bindAdmission({
        token: grant.token,
        runtimeOwnerToken: "runtime-one",
        admittedRunContext: await admitted("run-late-binding"),
      });
    expect(await bind()).toBe(true);
    expect(await bind()).toBe(false);
  });

  it("transfers fresh turn authority onto a process-stable bearer", async () => {
    const firstAdmission = await admitted("run-first-turn");
    const nextAdmission = await admitted("run-next-turn");
    const firstController = new AbortController();
    const nextController = new AbortController();
    const toolAuth = { agentDir: "/tmp/next-agent", store: { version: 1, profiles: {} } };
    const skillLibraryAuthoring: SkillLibraryAuthoringCapability = {
      target: "personal",
      defaultTarget: "personal",
      multipleProfiles: true,
      bind: () => {},
      invoke: async () => {
        throw new Error("unused");
      },
    };
    const stable = mintClient({
      context: { runId: "run-first-turn" },
      admittedRunContext: firstAdmission,
      abortSignal: firstController.signal,
    });
    const next = mintClient({
      context: { sessionKey: "agent:main:next", runId: "run-next-turn", senderIsOwner: true },
      admittedRunContext: nextAdmission,
      abortSignal: nextController.signal,
      skillLibraryAuthoring,
      toolAuth,
    });
    expect(activateCapture(grantParams(stable.token, "stale-capture"))).toBeTruthy();
    const first = resolveClient(grantParams(stable.token, "stale-capture"));
    expect(first?.isCurrent()).toBe(true);
    firstController.abort();
    expect(revokeClient(stable.token)).toBe(true);
    expect(first?.isCurrent()).toBe(false);
    const transfer = (runtimeOwnerToken: string) =>
      transferClient({
        sourceToken: next.token,
        targetToken: stable.token,
        runtimeOwnerToken,
      });

    expect(transfer("runtime-two")).toBe(false);
    expect(transfer("runtime-one")).toBe(true);

    expect(resolveClient(grantParams(stable.token, "stale-capture"))).toBeUndefined();
    expect(activateCapture(grantParams(stable.token, "next-capture"))).toBeTruthy();
    const transferred = resolveClient(grantParams(stable.token, "next-capture"));
    expect(transferred).toMatchObject({
      context: {
        sessionKey: "agent:main:next",
        runId: "run-next-turn",
        senderIsOwner: true,
      },
      admittedRunContext: nextAdmission,
      skillLibraryAuthoring,
      toolAuth,
    });
    expect(transferred?.skillLibraryAuthoring).toBe(skillLibraryAuthoring);
    expect(transferred?.isCurrent()).toBe(true);
    expect(first?.isCurrent()).toBe(false);
    expect(activateCapture(grantParams(next.token, "forged-source-capture"))).toBe(false);
    nextController.abort();
    expect(transferred?.isCurrent()).toBe(false);
    expect(resolveClient(grantParams(stable.token, "next-capture"))).toBeUndefined();
  });

  it("revokes the minted turn through admission, capture and warm bearer replacement", async () => {
    const stable = mintClient();
    const next = mintClient({ context: { nativeCronCreatorToolAllowlist: [] } });
    expect(next).not.toHaveProperty("owner");
    expect(
      bindAdmission({
        token: next.token,
        runtimeOwnerToken: "runtime-one",
        admittedRunContext: await admitted("run-minted-owner"),
        skillEnv: { SKILL_FIXTURE_KEY: "own" },
      }),
    ).toBe(true);
    const sourceCapture = activateCapture(grantParams(next.token, "source-capture"));
    expect(sourceCapture).toBeTruthy();
    expect(sourceCapture && sourceCapture.captureNativeToolAuthority(["read"])).toBe(true);
    expect(deactivateCapture(grantParams(next.token, "source-capture"))).toBe(true);
    expect(
      transferClient({
        sourceToken: next.token,
        targetToken: stable.token,
        runtimeOwnerToken: "runtime-one",
      }),
    ).toBe(true);
    const params = grantParams(stable.token, "process-capture");
    const processCapture = activateCapture(params);
    expect(processCapture).toBeTruthy();
    expect(processCapture && processCapture.captureNativeToolAuthority([])).toBe(true);
    const retained = resolveClient(params);
    expect(retained?.isCurrent()).toBe(true);
    expect(retained?.skillEnv).toEqual({ SKILL_FIXTURE_KEY: "own" });
    expect(deactivateCapture(params)).toBe(true);
    expect(revokeMinted(next)).toBe(true);
    expect(revokeMinted(next)).toBe(false);
    expect(activateCapture(params)).toBe(false);
    expect(retained?.isCurrent()).toBe(false);
  });

  it("fences delayed minted cleanup from successor turns and sibling grants", async () => {
    const first = mintClient({ admittedRunContext: await admitted("run-minted-first") });
    const second = mintClient({ admittedRunContext: await admitted("run-minted-second") });
    const third = mintClient({ admittedRunContext: await admitted("run-minted-third") });
    const sibling = mintClient({ context: { sessionKey: "agent:main:sibling" } });
    const otherRuntime = mintClient({ runtimeOwnerToken: "runtime-two" });
    const transfer = (sourceToken: string) =>
      transferClient({
        sourceToken,
        targetToken: first.token,
        runtimeOwnerToken: "runtime-one",
      });
    const params = grantParams(first.token, "same-process-capture");
    expect(transfer(second.token)).toBe(true);
    expect(activateCapture(params)).toBeTruthy();
    const secondRow = resolveClient(params);
    expect(revokeMinted(first)).toBe(false);
    expect(secondRow?.isCurrent()).toBe(true);

    expect(transfer(third.token)).toBe(true);
    expect(activateCapture(params)).toBeTruthy();
    const thirdRow = resolveClient(params);
    expect(secondRow?.isCurrent()).toBe(false);
    expect(revokeMinted(first)).toBe(false);
    expect(revokeMinted(second)).toBe(false);
    expect(revokeMinted(second)).toBe(false);
    expect(thirdRow?.isCurrent()).toBe(true);
    expect(revokeMinted(third)).toBe(true);
    expect(revokeMinted(third)).toBe(false);
    expect(activateCapture(params)).toBe(false);
    expect(thirdRow?.isCurrent()).toBe(false);
    expect(revokeClient(sibling.token)).toBe(true);
    expect(revokeClient(otherRuntime.token)).toBe(true);
  });

  it("revokes single grants and runtime-wide cleanup", () => {
    const successor = mintClient({
      context: { sessionKey: "agent:main:successor" },
      runtimeOwnerToken: "runtime-two",
    });
    const first = mintClient();
    mintClient({ context: { sessionKey: "agent:main:second" } });

    expect(revokeClient(first.token)).toBe(true);
    expect(revokeClient(first.token)).toBe(false);
    expect(revokeRuntime("runtime-one")).toBe(1);
    expect(revokeClient(successor.token)).toBe(true);
  });

  it("requires a session key for loopback client grants", () => {
    expect(() => mintClient({ context: { sessionKey: "  " } })).toThrow(/sessionKey is required/);
    expect(() => mintClient({ runtimeOwnerToken: "  " })).toThrow(/runtimeOwnerToken is required/);
  });

  describe("waitForMcpLoopbackClientGrantNativeToolAllowlist", () => {
    const LONG_TIMEOUT_MS = 60_000;
    // Time is controlled: the clock only moves when a test advances it, so a wait that
    // returns without an advance woke on its event, and its timeout timer is gone.
    const controlTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function mintNativeCaptureGrant(params: { runId: string; runtimeOwnerToken: string }) {
      const admittedRunContext = await admitted(params.runId);
      const grant = mintMcpLoopbackClientGrant({
        context: {
          sessionKey: `agent:main:${params.runId}`,
          senderIsOwner: false,
          nativeCronCreatorToolAllowlist: null,
        },
        runtimeOwnerToken: params.runtimeOwnerToken,
        admittedRunContext,
      });
      const capture = activateCapture({
        token: grant.token,
        runtimeOwnerToken: params.runtimeOwnerToken,
        captureKey: `capture-${params.runId}`,
      });
      if (!capture) {
        throw new Error("expected an active native capture");
      }
      controlTime();
      return { grant, capture };
    }

    it("returns immediately when the grant never gates on a native allowlist", async () => {
      const grant = mintMcpLoopbackClientGrant({
        context: { sessionKey: "agent:main:no-native-gate", senderIsOwner: false },
        runtimeOwnerToken: "runtime-one",
      });
      controlTime();
      await waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("returns immediately when the allowlist already resolved before the wait began", async () => {
      const { grant, capture } = await mintNativeCaptureGrant({
        runId: "already-resolved",
        runtimeOwnerToken: "runtime-one",
      });
      expect(capture.captureNativeToolAuthority(["read"])).toBe(true);
      await waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("wakes as soon as a real allowlist lands, not at the timeout, and the live value is fresh afterward", async () => {
      const { grant, capture } = await mintNativeCaptureGrant({
        runId: "wakes-on-capture",
        runtimeOwnerToken: "runtime-one",
      });
      const waitPromise = waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      // The wait subscribes synchronously when called, so the capture below lands on
      // a live waiter.
      expect(liveAllowlist(grant.token, "capture-wakes-on-capture")).toBeNull();
      expect(capture.captureNativeToolAuthority(["read", "exec"])).toBe(true);
      await waitPromise;
      expect(vi.getTimerCount()).toBe(0);
      // The wait function itself returns nothing; correctness depends on the
      // caller re-reading live state afterward rather than any pre-wait
      // snapshot — assert that live read directly.
      expect(liveAllowlist(grant.token, "capture-wakes-on-capture")).toEqual(["read", "exec"]);
    });

    it("a captureNativeToolAuthority(null) liveness probe does not wake waiters", async () => {
      const { grant, capture } = await mintNativeCaptureGrant({
        runId: "null-probe-no-wake",
        runtimeOwnerToken: "runtime-one",
      });
      let waitSettled = false;
      const waitPromise = waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: 60,
      }).then(() => {
        waitSettled = true;
      });
      // Re-arming the null placeholder (as prepare.ts does to probe liveness
      // before reporting a real list) must not be mistaken for a resolution.
      expect(capture.captureNativeToolAuthority(null)).toBe(true);
      await vi.advanceTimersByTimeAsync(59);
      expect(waitSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waitPromise;
      expect(waitSettled).toBe(true);
      expect(liveAllowlist(grant.token, "capture-null-probe-no-wake")).toBeNull();
    });

    it("wakes every concurrent waiter on the same grant together", async () => {
      const { grant, capture } = await mintNativeCaptureGrant({
        runId: "concurrent-waiters",
        runtimeOwnerToken: "runtime-one",
      });
      let firstSettled = false;
      let secondSettled = false;
      const first = waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      }).then(() => {
        firstSettled = true;
      });
      const second = waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      }).then(() => {
        secondSettled = true;
      });
      expect(capture.captureNativeToolAuthority(["read"])).toBe(true);
      await Promise.all([first, second]);
      expect(firstSettled).toBe(true);
      expect(secondSettled).toBe(true);
    });

    it("falls back once timeoutMs elapses with nothing resolved, leaving the allowlist null", async () => {
      const { grant } = await mintNativeCaptureGrant({
        runId: "timeout-fallback",
        runtimeOwnerToken: "runtime-one",
      });
      let settled = false;
      const waitPromise = waitForNativeToolAllowlist({ token: grant.token, timeoutMs: 30 }).then(
        () => {
          settled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(29);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waitPromise;
      expect(liveAllowlist(grant.token, "capture-timeout-fallback")).toBeNull();
    });

    it("does not leak a pending waiter when the grant is revoked before it ever captures", async () => {
      const { grant } = await mintNativeCaptureGrant({
        runId: "revoked-mid-wait",
        runtimeOwnerToken: "runtime-one",
      });
      const waitPromise = waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      revokeClient(grant.token);
      await waitPromise;
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not leak a pending waiter when its capture is deactivated before it ever captures", async () => {
      const { grant } = await mintNativeCaptureGrant({
        runId: "deactivated-mid-wait",
        runtimeOwnerToken: "runtime-one",
      });
      const waitPromise = waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      expect(
        deactivateCapture({
          token: grant.token,
          runtimeOwnerToken: "runtime-one",
          captureKey: "capture-deactivated-mid-wait",
        }),
      ).toBe(true);
      await waitPromise;
      expect(vi.getTimerCount()).toBe(0);
    });

    it("migrates a pending waiter across a warm-token transfer so it still wakes", async () => {
      const { grant } = await mintNativeCaptureGrant({
        runId: "transfer-mid-wait",
        runtimeOwnerToken: "runtime-one",
      });
      const waitPromise = waitForNativeToolAllowlist({
        token: grant.token,
        timeoutMs: LONG_TIMEOUT_MS,
      });
      const targetToken = "warm-target-token-transfer-mid-wait";
      expect(
        transferClient({
          sourceToken: grant.token,
          targetToken,
          runtimeOwnerToken: "runtime-one",
        }),
      ).toBe(true);
      const capture = activateCapture({
        token: targetToken,
        runtimeOwnerToken: "runtime-one",
        captureKey: "capture-transfer-mid-wait",
      });
      if (!capture) {
        throw new Error("expected an active native capture on the target token");
      }
      expect(capture.captureNativeToolAuthority(["exec"])).toBe(true);
      await waitPromise;
      expect(vi.getTimerCount()).toBe(0);
      expect(liveAllowlist(targetToken, "capture-transfer-mid-wait")).toEqual(["exec"]);
    });
  });
});
