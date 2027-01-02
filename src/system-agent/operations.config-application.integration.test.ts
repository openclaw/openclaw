import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createTestRuntime,
  useConfigCliIntegrationHarness,
} from "../cli/config-cli.integration.test-harness.js";
import { readConfigFileSnapshot, replaceConfigFile } from "../config/config.js";
import {
  registerRuntimeConfigWriteListener,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  getRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationClaim,
  type RuntimeConfigWriteApplicationStatus,
} from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { createDeferredCore } from "../shared/deferred.js";
import { appendSystemAgentAuditEntry } from "./audit.js";
import { executeSystemAgentOperation } from "./operations-execute.js";

// mock-isolation: The audit database is independent of config persistence and runtime receipt delivery.
vi.mock("./audit.js", () => ({ appendSystemAgentAuditEntry: vi.fn() }));

const { withConfigFileHarness } = useConfigCliIntegrationHarness();

describe("Setup config application feedback", () => {
  it("reports saved but deferred through the real approved config writer", async () => {
    await withConfigFileHarness(
      "setup-application-",
      '{"gateway":{"mode":"local"},"logging":{"level":"info"}}',
      async ({ configPath }) => {
        setRuntimeConfigSnapshot({ gateway: { mode: "local" }, logging: { level: "info" } });
        const application = {
          status: "deferred" as const,
          reason: "The previous plugin configuration remains active.",
          appliesWhen: "After the retained plugin work finishes.",
        };
        const unsubscribe = registerRuntimeConfigWriteListener((event) => {
          getRuntimeConfigWriteApplication(event)?.claim()?.settle(application);
        });
        const { runtime, logs } = createTestRuntime();
        try {
          const result = await executeSystemAgentOperation(
            { kind: "config-set", path: "logging.level", value: "debug" },
            runtime,
            { approved: true },
          );
          expect(JSON.parse(fs.readFileSync(configPath, "utf8")).logging.level).toBe("debug");
          expect(result).toMatchObject({ applied: true, runtimeApplication: application });
          expect(logs.join("\n")).toContain("Saved; waiting to apply");
          expect(logs.join("\n")).not.toContain("Change will apply without restarting");
          expect(appendSystemAgentAuditEntry).toHaveBeenLastCalledWith(
            expect.objectContaining({
              details: { path: "logging.level" },
            }),
          );
        } finally {
          unsubscribe();
        }
      },
    );
  });
  it.each(["applied", "unclaimed"] as const)(
    "reports %s rather than guessing activation",
    async (status) => {
      await withConfigFileHarness(
        "setup-application-",
        '{"logging":{"level":"info"}}',
        async () => {
          setRuntimeConfigSnapshot({ logging: { level: "info" } });
          const unsubscribe = registerRuntimeConfigWriteListener((event) => {
            if (status === "applied") {
              getRuntimeConfigWriteApplication(event)?.claim()?.settle(status);
            }
          });
          const { runtime, logs } = createTestRuntime();
          try {
            const result = await executeSystemAgentOperation(
              { kind: "config-set", path: "logging.level", value: "debug" },
              runtime,
              { approved: true },
            );
            expect(result).toMatchObject({ applied: true, runtimeApplication: status });
            expect(logs.join("\n")).toContain(
              status === "applied"
                ? "Saved and applied to the active Gateway"
                : "runtime application is not confirmed (unclaimed)",
            );
            const unchanged = await executeSystemAgentOperation(
              { kind: "config-set", path: "logging.level", value: "debug" },
              runtime,
              { approved: true },
            );
            expect(unchanged.runtimeApplication).toBeUndefined();
            expect(logs.join("\n")).toContain("No change");
          } finally {
            unsubscribe();
          }
        },
      );
    },
  );

  const reloadOff = { gateway: { mode: "local", reload: { mode: "off" } } } as const;
  const binding = {
    gateway: { mode: "local", bind: "lan", auth: { mode: "token", token: "synthetic-test-only" } },
  } as const;
  const conditionalRestart =
    "Automatic reload is off. Restart the gateway if it uses the changed settings.";
  const noRestartAdvice = ["Restart the gateway", "Start or restart the gateway"];
  const cases = [
    ...(["failed", "unclaimed"] as const).map((status) => ({
      name: `reload switch alone (${status})`,
      config: { gateway: { mode: "local", reload: { mode: "hybrid" } } } as const,
      status,
      path: "gateway.reload.mode",
      value: "off",
      saved: { gateway: { reload: { mode: "off" } } } as const,
      includes: [],
      excludes: [...noRestartAdvice, "Automatic reload is off."],
    })),
    {
      name: "logging change with reload off",
      config: { ...reloadOff, logging: { level: "info" } } as const,
      status: "failed",
      path: "logging.level",
      value: "debug",
      saved: { logging: { level: "debug" } },
      includes: [conditionalRestart],
      excludes: ["Restart the gateway to apply."],
    },
    {
      name: "client-only change with reload off",
      config: reloadOff,
      status: "unclaimed",
      path: "gateway.remote.sshIdentity",
      value: "work-key",
      saved: { gateway: { remote: { sshIdentity: "work-key" } } },
      includes: [conditionalRestart],
      excludes: ["Restart the gateway to apply.", "Start or restart the gateway to apply."],
    },
    {
      name: "Control UI display change with reload off",
      config: reloadOff,
      status: "failed",
      path: "ui.seamColor",
      value: "#334455",
      saved: { ui: { seamColor: "#334455" } },
      includes: [conditionalRestart],
      excludes: ["Restart the gateway to apply."],
    },
    {
      name: "hot setting with reload off",
      config: { gateway: { ...reloadOff.gateway, controlUi: { enabled: false } } },
      status: "failed",
      path: "gateway.controlUi.enabled",
      value: "true",
      saved: { gateway: { controlUi: { enabled: true } } },
      includes: ["Restart the gateway to apply."],
      excludes: ["Change will apply without restarting", conditionalRestart],
    },
    {
      name: "hot setting with reload on and no confirmation",
      config: { gateway: { mode: "local", controlUi: { enabled: false } } } as const,
      status: "unclaimed",
      path: "gateway.controlUi.enabled",
      value: "true",
      saved: { gateway: { controlUi: { enabled: true } } },
      includes: [],
      excludes: [
        ...noRestartAdvice,
        "Change will apply without restarting",
        "No gateway restart needed",
      ],
    },
    ...(["failed", "unclaimed", "stopped"] as const).map((status) => ({
      name: `restart-required binding change (${status})`,
      config: binding,
      status,
      path: "gateway.bind",
      value: "loopback",
      saved: { gateway: { bind: "loopback" } } as const,
      includes: [
        status === "failed"
          ? "Restart the gateway to apply."
          : "Start or restart the gateway to apply.",
      ],
      excludes: ["Change will apply without restarting", conditionalRestart],
    })),
    {
      name: "superseded port does not suggest reinstalling for the stale setting",
      config: { gateway: { mode: "local", port: 18789 } } as const,
      status: "superseded",
      path: "gateway.port",
      value: "19001",
      saved: { gateway: { port: 19001 } },
      includes: [],
      excludes: [...noRestartAdvice, "gateway install --force"],
    },
  ] satisfies Array<{
    name: string;
    config: OpenClawConfig;
    status: RuntimeConfigWriteApplicationStatus;
    path: string;
    value: string;
    saved: OpenClawConfig;
    includes: string[];
    excludes: string[];
  }>;
  it.for(cases)("preserves setting-specific advice: $name", async (scenario) => {
    await withConfigFileHarness(
      "setup-application-",
      JSON.stringify(scenario.config),
      async ({ configPath }) => {
        if (scenario.status !== "unclaimed") {
          setRuntimeConfigSnapshot(scenario.config);
        }
        const unsubscribe = registerRuntimeConfigWriteListener((event) => {
          if (scenario.status !== "unclaimed") {
            getRuntimeConfigWriteApplication(event)?.claim()?.settle(scenario.status);
          }
        });
        const { runtime, logs } = createTestRuntime();
        try {
          const result = await executeSystemAgentOperation(
            { kind: "config-set", path: scenario.path, value: scenario.value },
            runtime,
            { approved: true },
          );
          expect(result).toMatchObject({ applied: true, runtimeApplication: scenario.status });
          expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject(scenario.saved);
          const reply = logs.join("\n");
          expect(reply).toContain(`runtime application is not confirmed (${scenario.status})`);
          for (const expected of scenario.includes) {
            expect(reply).toContain(expected);
          }
          for (const unexpected of scenario.excludes) {
            expect(reply).not.toContain(unexpected);
          }
          expect(appendSystemAgentAuditEntry).toHaveBeenLastCalledWith(
            expect.objectContaining({ details: { path: scenario.path } }),
          );
        } finally {
          unsubscribe();
        }
      },
    );
  });

  it("preserves installed service and environment port guidance alongside the restart receipt", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", "18789");
    try {
      await withConfigFileHarness(
        "setup-application-",
        '{"gateway":{"mode":"local","port":18789}}',
        async ({ configPath }) => {
          setRuntimeConfigSnapshot({ gateway: { mode: "local", port: 18789 } });
          const unsubscribe = registerRuntimeConfigWriteListener((event) => {
            getRuntimeConfigWriteApplication(event)?.claim()?.settle("restart-pending");
          });
          const { runtime, logs } = createTestRuntime();
          try {
            const result = await executeSystemAgentOperation(
              { kind: "config-set", path: "gateway.port", value: "19001" },
              runtime,
              { approved: true },
            );
            expect(result).toMatchObject({ applied: true, runtimeApplication: "restart-pending" });
            expect(JSON.parse(fs.readFileSync(configPath, "utf8")).gateway.port).toBe(19001);
            expect(logs.join("\n")).toContain(
              "Saved; waiting for the Gateway to restart to apply.",
            );
            expect(logs.join("\n")).toContain("gateway install --force --port 19001");
            expect(logs.join("\n")).toContain(
              "OPENCLAW_GATEWAY_PORT currently selects port 18789; set it to 19001",
            );
          } finally {
            unsubscribe();
          }
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.for(["root", "include"] as const)(
    "audits the saved %s change even when another edit commits before the receipt settles",
    async (kind, { signal }) => {
      const raw =
        kind === "root"
          ? '{"gateway":{"mode":"local"},"logging":{"level":"info"}}'
          : '{"gateway":{"mode":"local"},"logging":{"$include":"./logging.json5"}}';
      await withConfigFileHarness("setup-application-", raw, async ({ configPath, tempDir }) => {
        if (kind === "include") {
          fs.writeFileSync(path.join(tempDir, "logging.json5"), '{"level":"info"}');
        }
        const before = await readConfigFileSnapshot();
        setRuntimeConfigSnapshot(before.runtimeConfig);
        const claimed = createDeferredCore<RuntimeConfigWriteApplicationClaim>();
        let claim: RuntimeConfigWriteApplicationClaim | null | undefined;
        const unsubscribe = registerRuntimeConfigWriteListener((event) => {
          const current = getRuntimeConfigWriteApplication(event)?.claim();
          if (current) {
            claim = current;
            claimed.resolve(current);
          }
        });
        const { runtime } = createTestRuntime();
        const operation = executeSystemAgentOperation(
          { kind: "config-set", path: "logging.level", value: "debug" },
          runtime,
          { approved: true },
        );
        try {
          const receipt = await racePromiseWithAbortSignal(claimed.promise, signal);
          const saved = await readConfigFileSnapshot();
          const hash = (bytes: string | null) =>
            createHash("sha256")
              .update(bytes ?? "")
              .digest("hex");
          expect(saved.sourceConfig.logging?.level).toBe("debug");
          expect(saved.hash).not.toBe(before.hash);
          if (kind === "include") {
            expect(saved.raw).toBe(raw);
          } else {
            expect(saved.raw).not.toBe(raw);
          }
          await replaceConfigFile({
            snapshot: saved,
            sourceConfig: {
              ...saved.sourceConfig,
              gateway: { ...saved.sourceConfig.gateway, port: 19001 },
            },
          });
          const later = fs.readFileSync(configPath, "utf8");
          expect(hash(later)).not.toBe(hash(saved.raw));
          receipt.settle("applied");
          expect(await racePromiseWithAbortSignal(operation, signal)).toMatchObject({
            applied: true,
            runtimeApplication: "applied",
          });
          expect(appendSystemAgentAuditEntry).toHaveBeenLastCalledWith(
            expect.objectContaining({
              configPath,
              configHashBefore: hash(raw),
              configHashAfter: hash(saved.raw),
              details: { path: "logging.level" },
            }),
          );
          expect(fs.readFileSync(configPath, "utf8")).toBe(later);
          expect(JSON.parse(later).gateway.port).toBe(19001);
        } finally {
          claim?.settle("stopped");
          unsubscribe();
          await operation.catch(() => {});
        }
      });
    },
  );

  it("does not write or request application without approval", async () => {
    const raw = '{"logging":{"level":"info"}}';
    await withConfigFileHarness("setup-application-", raw, async ({ configPath }) => {
      const listener = vi.fn();
      const unsubscribe = registerRuntimeConfigWriteListener(listener);
      try {
        const { runtime } = createTestRuntime();
        expect(
          await executeSystemAgentOperation(
            { kind: "config-set", path: "logging.level", value: "debug" },
            runtime,
          ),
        ).toMatchObject({ applied: false });
        expect(fs.readFileSync(configPath, "utf8")).toBe(raw);
        expect(listener).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
      }
    });
  });
});
