import fs from "node:fs";
import JSON5 from "json5";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createSystemAgentTool,
  type SystemAgentToolOptions,
} from "../agents/tools/system-agent-tool.js";
import {
  createTestRuntime,
  useConfigCliIntegrationHarness,
} from "../cli/config-cli.integration.test-harness.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { executeSystemAgentOperation, parseSystemAgentOperation } from "./operations.js";
import {
  createSystemAgentPluginMetadataTestSnapshot,
  type SystemAgentPluginMetadataTestSnapshot,
} from "./system-agent.test-helpers.js";

const audit = vi.hoisted(() => vi.fn());
vi.mock("./audit.js", () => ({ appendSystemAgentAuditEntry: audit }));

const { withConfigFileHarness } = useConfigCliIntegrationHarness();

// Exercise the model-facing action, host approval handoff, and real config writer.
// Only audit storage is replaced; the file read, validation, and deletion are real.
describe("setup config unset", () => {
  it.each([false, true])(
    "removes only the approved field unless authority expires during preparation=%s",
    async (expireAuthority) => {
      const raw = JSON.stringify({
        gateway: { mode: "local" },
        agents: {
          defaults: {
            fastModeDefault: false,
            thinkingDefault: "high",
            models: { "openai/gpt-5.2": { params: { fastMode: true } } },
            modelPolicy: { allow: ["openai/gpt-5.2"] },
          },
        },
      });
      await withConfigFileHarness("openclaw-setup-unset-", raw, async ({ configPath }) => {
        audit.mockClear();
        const proposalRef: NonNullable<SystemAgentToolOptions["proposalRef"]> = {};
        const directiveRef: NonNullable<SystemAgentToolOptions["directiveRef"]> = {};
        const args = { action: "config_unset", path: "agents.defaults.fastModeDefault" };
        const tool = createSystemAgentTool({ surface: "gateway", proposalRef, directiveRef });
        await tool.execute("propose", { ...args, approved: true });
        expect(tool.parameters).toMatchObject({
          properties: { action: { enum: expect.arrayContaining(["config_unset"]) } },
        });
        expect(proposalRef.operation).toEqual({ kind: "config-unset", path: args.path });
        expect(directiveRef.current).toBeUndefined();
        expect(fs.readFileSync(configPath, "utf8")).toBe(raw);
        expect(audit).not.toHaveBeenCalled();

        await createSystemAgentTool({
          surface: "gateway",
          proposalRef,
          directiveRef,
          approvalArmed: true,
        }).execute("approve", { ...args, approved: true });
        const directive = directiveRef.current;
        if (directive?.kind !== "approved-operation") {
          throw new Error("Expected the approved deletion to reach the host");
        }
        const output = createTestRuntime();
        let active = true;
        const configCli = await import("../cli/config-cli.js");
        const runConfigUnset = configCli.runConfigUnset;
        vi.spyOn(configCli, "runConfigUnset").mockImplementation((params) => {
          const result = runConfigUnset(params);
          // Revoke after CLI preparation starts, before its persistence guard runs.
          if (expireAuthority) {
            active = false;
          }
          return result;
        });
        const apply = () =>
          executeSystemAgentOperation(directive.operation, output.runtime, {
            approved: true,
            beforePersistentApply: () => {
              if (!active) {
                throw new Error("request authority expired");
              }
            },
          });
        if (expireAuthority) {
          await expect(apply()).rejects.toThrow();
          expect(output.errors.join("\n")).toContain("request authority expired");
          expect(fs.readFileSync(configPath, "utf8")).toBe(raw);
          expect(audit).not.toHaveBeenCalled();
          return;
        }
        expect(await apply()).toEqual({ applied: true });
        const saved = JSON5.parse(fs.readFileSync(configPath, "utf8"));
        expect(saved.agents.defaults).toEqual({
          thinkingDefault: "high",
          models: { "openai/gpt-5.2": { params: { fastMode: true } } },
          modelPolicy: { allow: ["openai/gpt-5.2"] },
        });
        expect(saved.gateway).toEqual({ mode: "local" });
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "config.unset",
            details: { path: args.path },
          }),
        );
      });
    },
  );
});

// End-to-end coverage for key-only env.vars paths: the parsed user command
// reaches the host approval handoff and the real config writer, sibling
// entries survive each approved removal, and an assignment-bearing key never
// becomes an operation at all. Only audit storage is replaced.
describe("setup config unset env.vars end to end", () => {
  let metadata: SystemAgentPluginMetadataTestSnapshot;
  beforeAll(() => {
    const config = {};
    setRuntimeConfigSnapshot(config, config);
    metadata = createSystemAgentPluginMetadataTestSnapshot(config);
  });
  afterAll(clearRuntimeConfigSnapshot);

  it.each(["EXAMPLE_NAME", "EXAMPLE_API_KEY"])(
    "routes a parsed key-only env.vars.%s command through approval and the real writer",
    async (key) => {
      const raw = JSON.stringify({
        gateway: { mode: "local" },
        env: {
          vars: {
            EXAMPLE_NAME: "synthetic-one",
            EXAMPLE_API_KEY: "synthetic-key",
            UNRELATED_RETAINED: "keep-me",
          },
        },
      });
      await withConfigFileHarness("openclaw-unset-env-vars-", raw, async ({ configPath }) => {
        audit.mockClear();

        // Assignment-bearing keys never parse into operations (no approval, no execution).
        expect(
          metadata.run(() =>
            parseSystemAgentOperation('config unset env.vars["EXAMPLE_NAME=secret"]'),
          ),
        ).toMatchObject({ kind: "none" });

        const operation = metadata.run(() =>
          parseSystemAgentOperation(`config unset env.vars.${key}`),
        );
        expect(operation).toMatchObject({ kind: "config-unset", path: `env.vars.${key}` });

        const proposalRef: NonNullable<SystemAgentToolOptions["proposalRef"]> = {};
        const directiveRef: NonNullable<SystemAgentToolOptions["directiveRef"]> = {};
        await createSystemAgentTool({ surface: "gateway", proposalRef, directiveRef }).execute(
          "propose",
          { action: "config_unset", path: `env.vars.${key}`, approved: true },
        );
        expect(proposalRef.operation).toEqual(operation);
        expect(directiveRef.current).toBeUndefined();
        // No write before approval.
        expect(fs.readFileSync(configPath, "utf8")).toBe(raw);
        expect(audit).not.toHaveBeenCalled();

        await createSystemAgentTool({
          surface: "gateway",
          proposalRef,
          directiveRef,
          approvalArmed: true,
        }).execute("approve", { action: "config_unset", path: `env.vars.${key}`, approved: true });
        const directive = directiveRef.current;
        if (directive?.kind !== "approved-operation") {
          throw new Error("Expected the approved deletion to reach the host");
        }
        expect(
          await executeSystemAgentOperation(directive.operation, createTestRuntime().runtime, {
            approved: true,
          }),
        ).toEqual({ applied: true });

        const saved = JSON5.parse(fs.readFileSync(configPath, "utf8"));
        expect(saved.env.vars[key]).toBeUndefined();
        expect(saved.env.vars.UNRELATED_RETAINED).toBe("keep-me");
        expect(saved.gateway).toEqual({ mode: "local" });
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "config.unset",
            details: { path: `env.vars.${key}` },
          }),
        );
      });
    },
  );
});
