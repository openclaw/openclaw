import { expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { applyJobPatch } from "../cron/service/jobs.js";
import type { CronJobPatch } from "../cron/types.js";
import {
  consumeCronCreatorAuthorityGrant,
  mintCronCreatorAuthorityGrant,
  resolveCronCreatorAuthorityGrantProvenance,
  revokeCronCreatorAuthorityRunScope,
} from "../gateway/cron-creator-authority-grant.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { createTestAdmittedRunContext } from "./admitted-run-context.test-support.js";
import {
  bindActiveOperatorTurnAuthority,
  bindActiveCronCreatorAuthorityResolver,
  bindCronManagementGrant,
  bindCronManagementToolConstruction,
  bindCronRequesterGrant,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapabilityResolver,
} from "./cron-creator-authority-context.js";
import { createCronTool } from "./tools/cron-tool.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";
import * as gatewayModule from "./tools/gateway.js";

function admittedFixture(
  runId: string,
  kind: "local" | "unknown" = "unknown",
  source: "operator" | "channel-owner" = "operator",
  callerScopedCreation?: true,
) {
  const caller = admittedCaller(runId);
  const authority = caller.approvalAuthority;
  const scope = createCronCreatorAuthorityCapability(
    runId,
    { kind },
    { source },
    undefined,
    undefined,
    callerScopedCreation,
  );
  if (!scope) {
    throw new Error("expected capability");
  }
  return {
    authority,
    scope,
    caller,
    run: <T>(run: () => T) =>
      runWithCronCreatorAuthorityCapability(scope, () =>
        withGatewayToolCallerIdentity(caller, run),
      ),
  };
}

function admittedCaller(runId: string) {
  const { operationalRunInstance } = createTestAdmittedRunContext(runId);
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  onTestFinished(() => {
    releaseAgentRunDelegatedAuthority(authority);
  });
  return {
    agentId: "main",
    sessionKey: "agent:main:control-ui",
    operationalRunInstance,
    approvalAuthority: authority,
  };
}

function creatorFixture(
  capability: Parameters<typeof runWithCronCreatorAuthorityCapability>[0],
  tool: string,
) {
  const resolve = vi.fn(async () => ({
    tools: [tool],
    provenance: { version: 1 as const, source: "final-executable-surface" as const },
  }));
  const creator = runWithCronCreatorAuthorityCapabilityResolver({
    capability,
    runId: capability.runId,
    resolve,
    run: () => bindActiveCronCreatorAuthorityResolver(capability.runId),
  });
  return { resolve, creator };
}

it.each(["add", "update"] as const)(
  "passes the finite tool selection to the creator on %s",
  async (action) => {
    setRuntimeConfigSnapshot({});
    onTestFinished(clearRuntimeConfigSnapshot);
    const runId = "exact-app-selection";
    const { scope, caller, run } = admittedFixture(runId, "local");
    const native = "mcp__codex_apps__gmail_get_profile";
    const toolsAllow = ["read", native];
    const job = {
      enabled: false,
      name: "Mail profile",
      sessionTarget: "isolated",
      schedule: { kind: "every", everyMs: 60_000 },
      payload: { kind: "agentTurn", message: "Read the profile.", toolsAllow },
    };
    await run(async () => {
      const gateway = vi
        .spyOn(gatewayModule, "callGatewayTool")
        .mockImplementation(async (method) =>
          method === "cron.get"
            ? {
                ...job,
                id: "mail",
                owner: { sessionKey: caller.sessionKey },
                configRevision: "sha256:test",
              }
            : { ok: true },
        );
      onTestFinished(() => gateway.mockRestore());
      const resolveCreatorToolAuthority = runWithCronCreatorAuthorityCapabilityResolver({
        capability: scope,
        runId,
        resolve: async (options) => ({
          tools: options?.requestedTools?.includes(native) ? ["read", native, "other"] : ["read"],
          provenance: { version: 1, source: "final-executable-surface" },
        }),
        run: () => bindActiveCronCreatorAuthorityResolver(runId),
      });
      const tool = createCronTool({
        runId,
        agentSessionKey: caller.sessionKey,
        creatorToolAllowlist: ["read"],
        resolveCreatorToolAuthority,
      });
      await tool.execute("mail", { action, id: "mail", toolsAllowMode: "exact", job });
      const [method, , body] = gateway.mock.calls.at(-1)!;
      expect(method).toBe(`cron.${action}`);
      const expected = { enabled: false, payload: { toolsAllow } };
      expect(body).toMatchObject(action === "add" ? expected : { patch: expected });
    });
  },
);

it.each(["add", "update", "conversion"] as const)(
  "refuses native app selections without saving a script %s",
  async (scenario) => {
    const action = scenario === "add" ? "add" : "update";
    setRuntimeConfigSnapshot({});
    onTestFinished(clearRuntimeConfigSnapshot);
    const runId = "script-native-selection";
    const { scope, caller, run } = admittedFixture(runId, "local");
    const native = "mcp__codex_apps__gmail_get_profile";
    const job = makeCronJob({
      id: "script",
      enabled: false,
      name: "Script read",
      payload:
        scenario === "conversion"
          ? { kind: "agentTurn", message: "Read profile", toolsAllow: [native] }
          : { kind: "script", script: "return {};", toolsAllow: ["read"] },
    });
    await run(async () => {
      const save = vi.fn();
      const gateway = vi
        .spyOn(gatewayModule, "callGatewayTool")
        .mockImplementation(async (method, _options, params) => {
          if (method === "cron.get") {
            return {
              ...job,
              owner: { sessionKey: caller.sessionKey },
              configRevision: "sha256:test",
            };
          }
          if (method === "cron.update") {
            applyJobPatch(
              {
                ...structuredClone(job),
                runtimeAuthority: {
                  version: 1,
                  runtimeId: "codex",
                  namespace: "codex.apps",
                  payload: { version: 2 },
                },
              },
              (params as { patch: CronJobPatch }).patch,
            );
          }
          save();
          return { ok: true };
        });
      onTestFinished(() => gateway.mockRestore());
      const resolveCreatorToolAuthority = runWithCronCreatorAuthorityCapabilityResolver({
        capability: scope,
        runId,
        resolve: async (options) => {
          if (scenario === "conversion") {
            throw new Error("creator discovery unavailable");
          }
          return {
            tools: options?.requestedTools?.includes(native) ? ["read", native] : ["read"],
            provenance: { version: 1, source: "final-executable-surface" },
          };
        },
        run: () => bindActiveCronCreatorAuthorityResolver(runId),
      });
      const tool = createCronTool({
        runId,
        agentSessionKey: caller.sessionKey,
        creatorToolAllowlist: ["read"],
        resolveCreatorToolAuthority,
      });
      const toolsAllow = [native];
      const input =
        scenario === "add"
          ? { job: { ...job, payload: { ...job.payload, toolsAllow } } }
          : {
              job: {
                payload:
                  scenario === "conversion"
                    ? { kind: "script", script: "return {};" }
                    : { toolsAllow },
              },
            };
      await expect(
        tool.execute("script", { action, id: "script", toolsAllowMode: "exact", ...input }),
      ).rejects.toThrow(/script.*agent turn/i);
      expect(save).not.toHaveBeenCalled();
      const methods = gateway.mock.calls.map(([method]) => method);
      if (scenario === "conversion") {
        expect(methods).toEqual(["cron.update"]);
      } else {
        expect(methods).not.toContain(`cron.${action}`);
      }
    });
  },
);

it("retains management construction before late admission without granting another caller or settled turn", async () => {
  const runId = "late-cli-owner";
  const caller = admittedCaller(runId);
  const scope = createCronCreatorAuthorityCapability(
    runId,
    { kind: "unknown" },
    { source: "channel-owner" },
  )!;
  let construct: ReturnType<typeof bindCronManagementToolConstruction>;
  await runWithCronCreatorAuthorityCapability(scope, async () => {
    expect(bindCronManagementToolConstruction("other-run")).toBeUndefined();
    construct = withoutGatewayToolCallerIdentity(() => bindCronManagementToolConstruction(runId));
    expect(construct).toBeTypeOf("function");
    await runInDetachedAsyncContext(async () => {
      expect(construct!(() => bindCronManagementGrant(runId))).toBeUndefined();
      await withGatewayToolCallerIdentity(admittedCaller("other-run"), () => {
        expect(construct!(() => bindCronManagementGrant(runId))).toBeUndefined();
      });
      await withGatewayToolCallerIdentity(caller, () => {
        expect(construct!(() => bindCronManagementGrant(runId))?.managementOnly).toBe(true);
      });
    });
  });
  const later = admittedFixture("later-owner");
  await later.run(() => {
    expect(bindCronManagementGrant(later.scope.runId)).toBeDefined();
    expect(construct!(() => bindCronManagementGrant(later.scope.runId))).toBeUndefined();
  });
});

it("retains the original caller predicate and rejects resolver use after revocation", async () => {
  let current = true;
  const capability = createCronCreatorAuthorityCapability(
    "native-creator",
    { kind: "local" },
    undefined,
    () => current,
  )!;
  await runWithCronCreatorAuthorityCapability(capability, async () => {
    const { creator, resolve } = creatorFixture(capability, "message");
    current = false;
    await expect(creator!()).rejects.toThrow(
      "This agent run is no longer active. Start a new turn to retry.",
    );
    expect(resolve).not.toHaveBeenCalled();
  });
});

it("binds an explicit exact-run origin and expires retained operator authority", async () => {
  const capability = createCronCreatorAuthorityCapability("owner-run", {
    kind: "external",
    channel: "discord",
  });
  if (!capability) {
    throw new Error("expected capability");
  }
  let retained: ReturnType<typeof bindActiveOperatorTurnAuthority>;
  await runWithCronCreatorAuthorityCapability(capability, async () => {
    expect(bindActiveOperatorTurnAuthority("other-run")).toBeUndefined();
    retained = bindActiveOperatorTurnAuthority("owner-run");
    expect(retained?.source).toBe("channel-owner");
    expect(() => retained?.assertActive()).not.toThrow();
  });
  expect(() => retained?.assertActive()).toThrow();
});
it.each([
  ["local", "operator", undefined],
  ["unknown", "operator", undefined],
  ["unknown", "channel-owner", undefined],
  ["unknown", "operator", true],
] as const)(
  "separates management, creation, and runtime authority for %s/%s (fresh=%s)",
  async (kind, source, callerScopedCreation) => {
    const runId = "control-ui-scope-run";
    const { scope, authority, run } = admittedFixture(runId, kind, source, callerScopedCreation);
    await run(async () => {
      expect(
        withoutGatewayToolCallerIdentity(() => bindCronManagementGrant(runId)),
      ).toBeUndefined();
      const management = bindCronManagementGrant(runId)!;
      expect(management.managementOnly).toBe(kind === "unknown" && !callerScopedCreation);
      for (const method of ["cron.list", "cron.get", "cron.update", "cron.run", "cron.remove"]) {
        expect(management.mint(method)).toMatchObject({ runId, token: expect.any(String) });
      }
      const operator = bindActiveOperatorTurnAuthority(runId);
      const { creator, resolve } = creatorFixture(scope, "read");
      if (kind === "local") {
        expect(operator?.source).toBe("local");
        await expect(creator!()).resolves.toMatchObject({ tools: ["read"] });
      } else {
        expect(operator).toBeUndefined();
        expect(creator).toBeUndefined();
        expect(resolve).not.toHaveBeenCalled();
        expect(() => mintCronCreatorAuthorityGrant(scope)).toThrow(
          "Automation creation is not granted",
        );
      }
      for (const method of ["cron.add", "cron.status", "cron.runs", "wake"]) {
        if (kind === "local" || callerScopedCreation) {
          expect(management.mint(method)).toBeUndefined();
        } else {
          expect(() => management.mint(method)).toThrow(
            "Use the Automations page for other actions",
          );
        }
      }
      const requester = bindCronRequesterGrant(runId);
      if (kind === "unknown" && !callerScopedCreation) {
        expect(requester).toBeUndefined();
        expect(() => management.mint("cron.add")).toThrow("management-only");
      } else if (callerScopedCreation) {
        const grant = requester!();
        expect(resolveCronCreatorAuthorityGrantProvenance(grant, runId)).toEqual({
          capturesRuntimeAuthority: false,
          callerScopedCreation: true,
        });
        expect(consumeCronCreatorAuthorityGrant(grant).authority).toBeUndefined();
        expect(() => consumeCronCreatorAuthorityGrant(grant)).toThrow(
          /no longer active|access has ended/,
        );
        const pending = requester!();
        revokeCronCreatorAuthorityRunScope(scope);
        expect(() => consumeCronCreatorAuthorityGrant(pending)).toThrow(
          /no longer active|access has ended/,
        );
        expect(() => requester!()).toThrow(/no longer active|access has ended/);
      }
      releaseAgentRunDelegatedAuthority(authority);
      expect(bindCronManagementGrant(runId)).toBeUndefined();
    });
  },
);

it("does not transfer an admin tool's authority to a replacement with the same run id", async () => {
  const runId = "control-ui-admin-run";
  const { caller, run } = admittedFixture(runId, "local");
  await run(async () => {
    const mint = bindCronManagementGrant(runId)?.mint;
    expect(mint).toBeTypeOf("function");
    expect(() => mint!("cron.get")).not.toThrow();
    const replacement = admittedCaller(runId);
    await withGatewayToolCallerIdentity({ ...caller, ...replacement }, async () => {
      expect(getGatewayToolCallerIdentity()?.approvalAuthority).toBe(replacement.approvalAuthority);
      expect(() => mint!("cron.get")).toThrow(
        "Retry from a fresh authenticated configured channel owner or Control UI administrator turn",
      );
    });
  });
});

it("exposes add but refuses incomplete capture and retired requester authority", async () => {
  setRuntimeConfigSnapshot({});
  onTestFinished(clearRuntimeConfigSnapshot);
  const runId = "remote-admin-capture";
  const { authority, caller, run } = admittedFixture(runId, "unknown", "operator", true);
  caller.sessionKey = "agent:main:remote";
  await run(async () => {
    const callGatewayTool = vi.fn();
    const gatewaySpy = vi
      .spyOn(gatewayModule, "callGatewayTool")
      .mockImplementation(callGatewayTool);
    onTestFinished(() => gatewaySpy.mockRestore());
    const tool = createCronTool({
      runId,
      agentSessionKey: caller.sessionKey,
      creatorToolAllowlist: ["read"],
      creatorToolAllowlistCaptureRef: {},
    });
    expect(tool.parameters).toHaveProperty(
      "properties.action.enum",
      expect.arrayContaining(["add", "list", "update"]),
    );
    await expect(
      tool.execute("incomplete", {
        action: "add",
        job: {
          schedule: { kind: "every", everyMs: 60_000 },
          payload: { kind: "agentTurn", message: "Read status" },
        },
      }),
    ).rejects.toThrow("did not capture the complete model-callable tool surface");
    expect(callGatewayTool).not.toHaveBeenCalled();
    const requester = bindCronRequesterGrant(runId)!;
    const grant = requester();
    releaseAgentRunDelegatedAuthority(authority);
    expect(() => consumeCronCreatorAuthorityGrant(grant)).toThrow(
      /no longer active|access has ended/,
    );
    expect(() => requester()).toThrow(/no longer active|access has ended/);
  });
});
