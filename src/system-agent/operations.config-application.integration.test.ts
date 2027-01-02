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
          expect(logs.join("\n").includes("Saved; waiting to apply")).toBe(true);
          expect(logs.join("\n").includes("Change will apply without restarting")).toBe(false);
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
  it.each(["applied", "applied-restart-required", "unclaimed"] as const)(
    "reports %s rather than guessing activation",
    async (status) => {
      await withConfigFileHarness(
        "setup-application-",
        '{"logging":{"level":"info"}}',
        async () => {
          setRuntimeConfigSnapshot({ logging: { level: "info" } });
          const unsubscribe = registerRuntimeConfigWriteListener((event) => {
            if (status !== "unclaimed") {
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
            expect(
              logs
                .join("\n")
                .includes(
                  status === "applied"
                    ? "Saved. The Gateway processed the configuration update."
                    : status === "applied-restart-required"
                      ? "Saved. The Gateway processed the update, but a recovery restart is required."
                      : "runtime application is not confirmed (unclaimed)",
                ),
            ).toBe(true);
            const unchanged = await executeSystemAgentOperation(
              { kind: "config-set", path: "logging.level", value: "debug" },
              runtime,
              { approved: true },
            );
            expect(unchanged.runtimeApplication).toBeUndefined();
            expect(logs.join("\n").includes("No change")).toBe(true);
          } finally {
            unsubscribe();
          }
        },
      );
    },
  );

  it.each([
    ["applied", true],
    ["applied-restart-required", true],
    ["restart-pending", true],
    ["restart-pending", false],
  ] as const)(
    "keeps credential feedback alongside %s guidance with startup selection %s",
    async (status, startup) => {
      const restart = status === "restart-pending";
      const initial: OpenClawConfig = {
        gateway: { mode: "local", port: 18789, auth: { mode: "token" } },
      };
      await withConfigFileHarness(
        "setup-application-",
        JSON.stringify(initial),
        async ({ configPath }) => {
          setRuntimeConfigSnapshot(initial);
          const { runtime, logs } = createTestRuntime();
          const unsubscribe = registerRuntimeConfigWriteListener((event) => {
            getRuntimeConfigWriteApplication(event)
              ?.claim()
              ?.settle(status, {
                sourceConfig: { gateway: { auth: { mode: "token", token: "fixture-only" } } },
                auth: startup ? { key: "token", startup: true } : undefined,
              });
          });
          try {
            const gateway = {
              ...initial.gateway,
              port: restart ? 19001 : 18789,
              auth: {
                mode: "token",
                token: { source: "env", provider: "default", id: "SETUP_NEXT_AUTH" },
              },
            };
            const result = await executeSystemAgentOperation(
              { kind: "config-set", path: "gateway", value: JSON.stringify(gateway) },
              runtime,
              { approved: true },
            );
            const reply = logs.join("\n");
            expect(result.applied).toBe(true);
            expect(result.runtimeApplication).toBe(
              status === "applied" ? "startup-auth-override" : status,
            );
            expect(
              JSON.parse(fs.readFileSync(configPath, "utf8")).gateway.auth.token.id ===
                "SETUP_NEXT_AUTH",
            ).toBe(true);
            expect(reply.includes("startup override")).toBe(startup);
            expect(reply.includes("not confirmed")).toBe(!startup);
            expect(/Saved and applied|retry|fixture-only/.test(reply)).toBe(false);
            expect(reply.includes("recovery restart")).toBe(status === "applied-restart-required");
            expect(reply.includes("gateway install --force --port 19001")).toBe(restart);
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
  const unconfirmedCases = [
    {
      name: "reload switch alone, explicit hybrid",
      config: { gateway: { mode: "local", reload: { mode: "hybrid" } } },
      path: "gateway.reload.mode",
      value: "off",
      saved: { gateway: { reload: { mode: "off" } } } as const,
      recovery: "none",
    },
    {
      name: "reload switch alone, default mode",
      config: { gateway: { mode: "local" } },
      path: "gateway.reload.mode",
      value: "off",
      saved: { gateway: { reload: { mode: "off" } } } as const,
      recovery: "none",
    },
    {
      name: "enable automatic reload",
      config: reloadOff,
      path: "gateway.reload.mode",
      value: "hybrid",
      saved: { gateway: { reload: { mode: "hybrid" } } } as const,
      recovery: "none",
    },
    {
      name: "logging change with reload off",
      config: { ...reloadOff, logging: { level: "info" } },
      path: "logging.level",
      value: "debug",
      saved: { logging: { level: "debug" } },
      recovery: "conditional",
    },
    {
      name: "client-only change with reload off",
      config: reloadOff,
      path: "gateway.remote.sshIdentity",
      value: "work-key",
      saved: { gateway: { remote: { sshIdentity: "work-key" } } },
      recovery: "conditional",
    },
    {
      name: "Control UI display change with reload off",
      config: reloadOff,
      path: "ui.seamColor",
      value: "#334455",
      saved: { ui: { seamColor: "#334455" } },
      recovery: "conditional",
    },
    {
      name: "hot setting with reload off",
      config: { gateway: { ...reloadOff.gateway, controlUi: { enabled: false } } },
      path: "gateway.controlUi.enabled",
      value: "true",
      saved: { gateway: { controlUi: { enabled: true } } },
      recovery: "restart",
    },
    {
      name: "hot setting with reload on and no confirmation",
      config: { gateway: { mode: "local", controlUi: { enabled: false } } },
      path: "gateway.controlUi.enabled",
      value: "true",
      saved: { gateway: { controlUi: { enabled: true } } },
      recovery: "none",
    },
    {
      name: "restart-required binding change with reload on",
      config: binding,
      path: "gateway.bind",
      value: "loopback",
      saved: { gateway: { bind: "loopback" } } as const,
      recovery: "restart",
    },
    {
      name: "installed Gateway port change",
      config: { gateway: { mode: "local", port: 18789 } },
      path: "gateway.port",
      value: "19001",
      saved: { gateway: { port: 19001 } },
      recovery: "restart",
    },
    {
      name: "restart-required binding change with reload off",
      config: { gateway: { ...binding.gateway, reload: { mode: "off" } } },
      path: "gateway.bind",
      value: "loopback",
      saved: { gateway: { bind: "loopback" } } as const,
      recovery: "restart",
    },
  ] satisfies Array<{
    name: string;
    config: OpenClawConfig;
    path: string;
    value: string;
    saved: OpenClawConfig;
    recovery: "none" | "conditional" | "restart";
  }>;
  const noPrediction = ["Change will apply without restarting", "No gateway restart needed"];
  const cases = [
    ...unconfirmedCases.flatMap(({ recovery, name, config, path: settingPath, value, saved }) =>
      (["failed", "unclaimed", "stopped"] as const).map((status) => ({
        name: `${name} (${status})`,
        config,
        path: settingPath,
        value,
        saved,
        status,
        includes:
          recovery === "restart"
            ? [
                status === "failed"
                  ? "Restart the gateway to apply."
                  : "Start or restart the gateway to apply.",
              ]
            : recovery === "conditional"
              ? [conditionalRestart]
              : [],
        excludes: [
          ...noPrediction,
          ...(recovery === "none" ? [...noRestartAdvice, "Automatic reload is off."] : []),
          ...(recovery === "conditional"
            ? ["Restart the gateway to apply.", "Start or restart the gateway to apply."]
            : []),
          ...(recovery === "restart" ? [conditionalRestart] : []),
        ],
      })),
    ),
    {
      name: "superseded port does not suggest reinstalling for the stale setting",
      config: { gateway: { mode: "local", port: 18789 } },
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
          if (scenario.status === "superseded") {
            expect(reply.includes("superseded")).toBe(true);
            expect(/retry|not confirmed/i.test(reply)).toBe(false);
          } else {
            expect(
              reply.includes(`runtime application is not confirmed (${scenario.status})`),
            ).toBe(true);
          }
          for (const expected of scenario.includes) {
            expect(reply.includes(expected)).toBe(true);
          }
          for (const unexpected of scenario.excludes) {
            expect(reply.includes(unexpected)).toBe(false);
          }
          if (scenario.path === "gateway.port" && scenario.status !== "superseded") {
            expect(reply.includes("gateway install --force --port 19001")).toBe(true);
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

  it.each(["restart-pending", "source-accepted-reload-off"] as const)(
    "preserves service and environment port guidance for %s",
    async (status) => {
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", "18789");
      try {
        await withConfigFileHarness(
          "setup-application-",
          '{"gateway":{"mode":"local","port":18789}}',
          async ({ configPath }) => {
            setRuntimeConfigSnapshot({ gateway: { mode: "local", port: 18789 } });
            const unsubscribe = registerRuntimeConfigWriteListener((event) => {
              getRuntimeConfigWriteApplication(event)?.claim()?.settle(status);
            });
            const { runtime, logs } = createTestRuntime();
            try {
              const result = await executeSystemAgentOperation(
                { kind: "config-set", path: "gateway.port", value: "19001" },
                runtime,
                { approved: true },
              );
              expect(result).toMatchObject({ applied: true, runtimeApplication: status });
              expect(JSON.parse(fs.readFileSync(configPath, "utf8")).gateway.port).toBe(19001);
              expect(
                logs
                  .join("\n")
                  .includes(
                    status === "restart-pending"
                      ? "Saved; waiting for the Gateway to restart to apply."
                      : "Automatic reload is off. Restart the gateway to apply.",
                  ),
              ).toBe(true);
              expect(logs.join("\n").includes("gateway install --force --port 19001")).toBe(true);
              expect(
                logs
                  .join("\n")
                  .includes("OPENCLAW_GATEWAY_PORT currently selects port 18789; set it to 19001"),
              ).toBe(true);
            } finally {
              unsubscribe();
            }
          },
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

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
