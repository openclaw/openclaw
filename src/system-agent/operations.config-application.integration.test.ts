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
} from "../config/runtime-write-application.js";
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
              details: expect.objectContaining({ runtimeApplication: application }),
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

  it("preserves restart guidance when automatic reload is off", async () => {
    await withConfigFileHarness(
      "setup-application-",
      '{"gateway":{"mode":"local","reload":{"mode":"off"}},"logging":{"level":"info"}}',
      async ({ configPath }) => {
        setRuntimeConfigSnapshot({
          gateway: { mode: "local", reload: { mode: "off" } },
          logging: { level: "info" },
        });
        const unsubscribe = registerRuntimeConfigWriteListener((event) => {
          getRuntimeConfigWriteApplication(event)?.claim()?.settle("failed");
        });
        const { runtime, logs } = createTestRuntime();
        try {
          const result = await executeSystemAgentOperation(
            { kind: "config-set", path: "logging.level", value: "debug" },
            runtime,
            { approved: true },
          );
          expect(result).toMatchObject({ applied: true, runtimeApplication: "failed" });
          expect(JSON.parse(fs.readFileSync(configPath, "utf8")).logging.level).toBe("debug");
          expect(logs.join("\n")).toContain(
            "Automatic reload is off. Restart the gateway to apply.",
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
              details: expect.objectContaining({ runtimeApplication: "applied" }),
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
