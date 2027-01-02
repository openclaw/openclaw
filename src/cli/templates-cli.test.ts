import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as cliTestHelpers from "./templates-cli.test-helpers.js";

const enabledTemplatesConfig = {
  gateway: { controlUi: { experimental: { templates: true } } },
};

const disabledTemplatesConfig = {
  gateway: { controlUi: { experimental: { templates: false } } },
};

const mocks = await vi.hoisted(async () => ({
  runtime: (await import("./test-runtime-mock.js")).createInertRuntime(vi),
  loadConfig: vi.fn<() => Record<string, unknown>>(() => ({})),
  readCurrentConfigForPolicyCheck: vi.fn(),
  listConfiguredMcpServers: vi.fn(),
  applyTemplateAddPlanStateless: vi.fn(),
  withOpenClawStateLease: vi.fn(),
  leaseAssertOwned: vi.fn(),
  localAssertCurrent: vi.fn(),
  localSignal: new AbortController().signal,
  createLocalTemplateConversationAdapters: vi.fn(),
  preflightTemplatePackage: vi.fn(),
  waitForAgentRuntime: vi.fn(),
  prepareAgentSession: vi.fn(),
  onAgentReady: vi.fn(),
  onSetupEvent: vi.fn(),
}));

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  getRuntimeConfig: mocks.loadConfig,
  loadConfig: mocks.loadConfig,
}));

vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  readCurrentConfigForPolicyCheck: mocks.readCurrentConfigForPolicyCheck,
}));

vi.mock("../config/mcp-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/mcp-config.js")>()),
  listConfiguredMcpServers: mocks.listConfiguredMcpServers,
}));

vi.mock("../templates/packages.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../templates/packages.js")>()),
  preflightTemplatePackage: mocks.preflightTemplatePackage,
}));

vi.mock("../state/openclaw-state-lease.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-lease.js")>()),
  withOpenClawStateLease: mocks.withOpenClawStateLease,
}));

vi.mock("../templates/add-stateless.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../templates/add-stateless.js")>()),
  applyTemplateAddPlanStateless: mocks.applyTemplateAddPlanStateless,
}));

// mock-isolation: CLI unit tests bypass live Gateway ownership probes; the owner guard has its own test.
vi.mock("./local-state-owner.js", () => ({
  runWithLocalStateOwner: async ({
    runLocal,
  }: {
    runLocal: (scope: { assertCurrent: () => void; signal: AbortSignal }) => Promise<void>;
  }) => await runLocal({ assertCurrent: mocks.localAssertCurrent, signal: mocks.localSignal }),
}));
// mock-isolation: command wiring uses no live cron store; scheduler behavior is covered by Template Add integration tests.
vi.mock("../cron/local-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cron/local-service.js")>()),
  withLocalCronService: async (_getConfig: unknown, run: (cron: unknown) => Promise<unknown>) =>
    run({}),
}));
// mock-isolation: this command test verifies adapter wiring; normal session/model owners are covered separately.
vi.mock("./templates-agent-conversation.js", () => ({
  createLocalTemplateConversationAdapters: mocks.createLocalTemplateConversationAdapters,
}));

const { registerTemplatesCli } = await import("./templates-cli.js");
const { runTemplatesAddCommand } = await import("./templates-cli.runtime.js");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function writeManifest(value: unknown = cliTestHelpers.minimalManifest): Promise<string> {
  return await cliTestHelpers.writeManifestFile(tempDirs, value);
}

async function runCli(args: string[]) {
  mocks.runtime.writeJson.mockClear();
  const program = new Command().exitOverride();
  registerTemplatesCli(program);
  try {
    await program.parseAsync(args, { from: "user" });
  } catch (error) {
    if (!(error instanceof Error && error.message === "exit 1")) {
      throw error;
    }
  }
}

async function add(args: string[], source?: string) {
  await runCli(["templates", "add", source ?? (await writeManifest()), ...args]);
  return args.includes("--json") ? output() : undefined;
}

function output() {
  return mocks.runtime.writeJson.mock.calls[0]?.[0];
}
const logLines = () => mocks.runtime.log.mock.calls.map(([line]) => String(line));

describe("templates cli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfig.mockReset().mockReturnValue(enabledTemplatesConfig);
    mocks.readCurrentConfigForPolicyCheck.mockReset().mockReturnValue(enabledTemplatesConfig);
    mocks.listConfiguredMcpServers.mockReset().mockResolvedValue({
      ok: true,
      mcpServers: {},
    });
    mocks.waitForAgentRuntime.mockReset().mockResolvedValue("applied");
    mocks.localAssertCurrent.mockReset();
    mocks.createLocalTemplateConversationAdapters.mockReset().mockReturnValue({
      prepareAgentSession: mocks.prepareAgentSession,
      waitForAgentRuntime: mocks.waitForAgentRuntime,
      onAgentReady: mocks.onAgentReady,
      onSetupEvent: mocks.onSetupEvent,
    });
    mocks.preflightTemplatePackage.mockReset().mockResolvedValue({
      ok: false,
      code: "package_install_unavailable",
      message: "Package preflight is unavailable.",
    });
    mocks.applyTemplateAddPlanStateless.mockReset().mockImplementation(async (plan) => ({
      status: "complete",
      agent: plan.agent,
    }));
    mocks.leaseAssertOwned.mockReset();
    mocks.withOpenClawStateLease
      .mockReset()
      .mockImplementation(
        async (_options, run) => await run({ assertOwned: mocks.leaseAssertOwned }),
      );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["inspect", ""],
    ["add", "  ", "--dry-run"],
    ["validate", ""],
    ["dev", ".", "--workspace", ""],
    ["add", ".", "--dry-run", "--workspace", "  "],
  ])("rejects blank Template paths: %s %s", async (...args) => {
    await expect(runCli(["templates", ...args, "--json"])).rejects.toThrow(/must not be blank/);
  });

  it("does not announce an added agent when the workspace appears after planning", async () => {
    const workspace = join(tempDirs.make("openclaw-template-add-"), "workspace");
    const { applyTemplateAddPlanStateless } = await vi.importActual<
      typeof import("../templates/add-stateless.js")
    >("../templates/add-stateless.js");
    mocks.applyTemplateAddPlanStateless.mockImplementationOnce(async (plan, options) => {
      await mkdir(workspace);
      return applyTemplateAddPlanStateless(plan, options);
    });

    await add(["--workspace", workspace]);

    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("created after planning"),
    );
    expect(logLines()).not.toContainEqual(expect.stringMatching(/^(Added agent|Workspace):/));
  });

  it.for([
    { configCommitted: true, hint: "Check agent demo-agent" },
    { configCommitted: false, hint: "Check workspace" },
  ])("reports incomplete rollback: $hint", async ({ configCommitted, hint }) => {
    const workspace = join(tempDirs.make("openclaw-template-add-"), "workspace");
    const expectedPath = await cliTestHelpers.canonicalFuturePath(workspace);
    mocks.applyTemplateAddPlanStateless.mockImplementationOnce(async (plan) => ({
      status: "partial",
      agent: plan.agent,
      workspaceCreated: true,
      configCommitted,
      error: { code: "add_rollback_incomplete", message: "Cleanup failed" },
    }));

    await add(["--workspace", workspace]);

    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runtime.error).toHaveBeenCalledWith("Cleanup failed");
    expect(mocks.runtime.error).toHaveBeenCalledWith(`${hint}: ${expectedPath}`);
    expect(logLines()).not.toContainEqual(expect.stringMatching(/^(Added agent|Workspace):/));
  });

  it("blocks local Add while Templates is off", async () => {
    mocks.loadConfig.mockReturnValue(disabledTemplatesConfig);
    mocks.readCurrentConfigForPolicyCheck.mockReturnValue(disabledTemplatesConfig);
    expect(await add(["--dry-run", "--json"])).toMatchObject({
      ok: false,
      error: { code: "templates_labs_disabled" },
    });
    expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();
  });

  it("keeps a partial Add result when deferred workspace setup fails", async () => {
    const workspace = await import("../agents/workspace-preparation.js");
    const seed = vi.spyOn(workspace, "seedDeferredWorkspaceDefaults");
    onTestFinished(() => seed.mockRestore());
    seed.mockRejectedValueOnce(new Error("disk full"));
    mocks.applyTemplateAddPlanStateless.mockImplementationOnce(async (plan) => ({
      status: "partial",
      agentRetained: true,
      agent: plan.agent,
      error: { code: "bootstrap_failed", message: "Bootstrap failed." },
    }));

    expect(await add(["--json"])).toMatchObject({
      status: "partial",
      agentRetained: true,
      agent: { finalId: expect.any(String) },
      error: {
        code: "bootstrap_failed",
        message: expect.stringMatching(/Bootstrap failed.*disk full/),
      },
    });
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
  });

  it.each([true, false])("reports MCP config read failures (json=%s)", async (json) => {
    const error = "Config file is invalid; fix it before using MCP config commands.";
    mocks.listConfiguredMcpServers.mockResolvedValueOnce({ ok: false, path: "cfg", error });
    const out = await add(json ? ["--dry-run", "--json"] : ["--dry-run"]);
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    if (json) {
      expect(out).toEqual({
        schemaVersion: "openclaw.templateAddPlan.v1",
        stability: "experimental",
        ok: false,
        error: { code: "config_unavailable", message: error },
      });
      expect(mocks.runtime.error).not.toHaveBeenCalled();
    } else {
      expect(mocks.runtime.error).toHaveBeenCalledWith(error);
    }
  });

  it("resolves a registry name to verified artifact bytes for dry-run and scoped Add", async () => {
    const registry = await registryFixture();
    const workspace = join(tempDirs.make("openclaw-registry-cli-"), "workspace");
    const preview = await add(["--dry-run", "--json", "--workspace", workspace], registry.name);
    expect(preview).toMatchObject({
      template: {
        name: registry.name,
        version: "1.2.3",
        integrityKind: "artifact",
        integrity: registry.integrity,
      },
      summary: { blockedActions: 0 },
    });
    expect(existsSync(workspace)).toBe(false);
    expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();
    expect(mocks.withOpenClawStateLease).not.toHaveBeenCalled();
    expect(mocks.createLocalTemplateConversationAdapters).not.toHaveBeenCalled();
    expect(mocks.loadConfig).not.toHaveBeenCalled();
    expect(mocks.listConfiguredMcpServers).toHaveBeenCalledWith({ observe: false });
    let extractedRoot = "";
    mocks.applyTemplateAddPlanStateless.mockImplementationOnce(async (plan) => {
      extractedRoot = plan.template.packageRoot;
      expect(await readFile(join(extractedRoot, "workspace", "AGENTS.md"), "utf8")).toBe(
        "# Demo\n",
      );
      return {
        status: "partial",
        agent: plan.agent,
        error: { code: "fixture_partial", message: "Inspect retained resources." },
      };
    });
    expect(await add(["--json", "--workspace", workspace], registry.name)).toMatchObject({
      status: "partial",
      error: { code: "fixture_partial" },
    });
    expect(existsSync(extractedRoot)).toBe(false);
    expect(mocks.runtime.writeJson).toHaveBeenCalledTimes(1);
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
  });

  it("keeps registry trust acknowledgement separate from dependency preflight", async () => {
    const registry = await registryFixture("trust");
    expect(await add(["--dry-run", "--json"], registry.name)).toMatchObject({
      riskAcknowledgementRequired: true,
    });
    expect(await add(["--acknowledge-clawhub-risk", "--json"], registry.name)).toMatchObject({
      status: "complete",
    });
    mocks.applyTemplateAddPlanStateless.mockClear();
    const stateDir = tempDirs.make("blocked-template-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const blocked = await registryFixture("dependency");
    expect(await add(["--acknowledge-clawhub-risk", "--json"], registry.name)).toMatchObject({
      summary: { blockedActions: 1 },
      blockers: expect.arrayContaining([
        expect.objectContaining({ code: "package_install_unavailable" }),
      ]),
    });
    expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();
    expect(
      existsSync(join(stateDir, "templates", "sources", blocked.integrity.slice(7) + ".tgz")),
    ).toBe(false);
  });

  it.for(["family", "name", "digest", "version", "trust"] as const)(
    "rejects registry %s mismatches before applying",
    async (failure) => {
      const registry = await registryFixture(failure);
      expect(await add(["--json"], registry.name)).toMatchObject({
        error: {
          code:
            failure === "digest"
              ? "clawhub_artifact_integrity_mismatch"
              : failure === "version"
                ? "clawhub_version_unavailable"
                : failure === "trust"
                  ? "clawhub_risk_acknowledgement_required"
                  : "clawhub_identity_mismatch",
        },
      });
      expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();
    },
  );

  it("strips terminal controls from invalid registry manifest diagnostics", async () => {
    const registry = await registryFixture("manifest");
    await add([], registry.name);
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    const message = String(mocks.runtime.error.mock.calls[0]?.[0]);
    expect(message).toContain("Downloaded Template package manifest is invalid");
    expect(message).toContain("evil");
    expect(message).not.toMatch(/[\u202e\u009b]/u);
    expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();
  });

  it("prints versioned experimental JSON for a development manifest", async () => {
    const manifestPath = await writeManifest();

    await runCli(["templates", "inspect", manifestPath, "--json"]);

    expect(output()).toMatchObject({
      schemaVersion: "openclaw.templateInspect.v1",
      stability: "experimental",
      valid: true,
      source: { kind: "development", version: "0.0.0-development" },
      manifest: { schemaVersion: 1, agent: { id: "demo-agent" } },
    });
  });

  it.for([undefined, "demo-agent-two", ""])("plans package with override %s", async (agentId) => {
    const { root, workspace } = await cliTestHelpers.writePackageFixture(tempDirs);
    const expectedWorkspace = await cliTestHelpers.canonicalFuturePath(workspace);
    if (agentId) {
      mocks.loadConfig.mockReturnValue({
        ...enabledTemplatesConfig,
        agents: { entries: { "demo-agent": {} } },
      });
    }
    const args = ["--dry-run", "--workspace", workspace, "--json"];
    args.push(...(agentId === undefined ? [] : ["--agent-id", agentId]));
    await add(args, root);
    const blockedActions = agentId === "" ? 2 : 1;
    expect(output()).toMatchObject({
      schemaVersion: "openclaw.templateAddPlan.v1",
      stability: "experimental",
      template: { kind: "package", name: "@acme/demo-agent", version: "1.2.3" },
      agent: {
        requestedId: "demo-agent",
        finalId: agentId ?? "demo-agent",
        workspace: expectedWorkspace,
      },
      summary: { agentActions: 1, workspaceActions: 2, packageActions: 1, blockedActions },
    });
    if (agentId === "") {
      expect(output()).toMatchObject({
        blockers: expect.arrayContaining([expect.objectContaining({ code: "invalid_agent_id" })]),
        actions: expect.arrayContaining([
          expect.objectContaining({ kind: "agent", blocked: true }),
        ]),
      });
    }
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    expect(existsSync(workspace)).toBe(false);
  });

  it("redacts credentials and sanitizes MCP targets in add previews", async () => {
    const manifestPath = await writeManifest({
      ...cliTestHelpers.minimalManifest,
      mcpServers: {
        remote: {
          url: "https://example.com/mcp?token=abc123&mode=ok",
          transport: "streamable-http",
        },
        server: { command: "node\u001b[2Jevil\narg" },
      },
    });
    const workspace = join(tempDirs.make("openclaw-templates-add-"), "workspace");
    await runTemplatesAddCommand(manifestPath, { dryRun: true, workspace });

    const printed = logLines().join("\n");
    expect(printed).not.toMatch(/^Experimental:/m);
    expect(printed).toContain("MCP remote: https://example.com/mcp?token=***&mode=ok");
    expect(printed).not.toContain("abc123");
    expect(printed).toContain("MCP server: nodeevil\\narg");
    expect(printed).not.toContain("\u001b[2J");
  });

  it("discloses capability escalations in the human dry-run", async () => {
    const path = await writeManifest({
      ...cliTestHelpers.minimalManifest,
      agent: { ...cliTestHelpers.minimalManifest.agent, tools: { allow: ["read"] } },
      mcpServers: {
        docs: {
          command: "node",
          env: { API_TOKEN: "${GITHUB_TOKEN}" },
          toolFilter: { include: ["search_*"] },
        },
      },
    });

    await add(["--dry-run"], path);

    expect(logLines()).toEqual(
      expect.arrayContaining([
        "Capability escalations (2):",
        expect.stringMatching(/^ {2}! agent:demo-agent/),
        expect.stringMatching(/^ {2}! mcpServer:docs/),
        expect.stringContaining('"env":["API_TOKEN"]'),
      ]),
    );
  });

  it("does not Add when Templates was disabled after planning", async () => {
    mocks.readCurrentConfigForPolicyCheck.mockReturnValue(disabledTemplatesConfig);
    expect(await add(["--json"])).toMatchObject({
      status: "failed",
      error: { code: "templates_labs_disabled" },
    });
    expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();
  });

  it("stops Add effects when Templates is disabled after apply begins", async () => {
    const commitEffect = vi.fn();
    mocks.applyTemplateAddPlanStateless.mockImplementationOnce(async (_plan, options) => {
      await Promise.resolve();
      mocks.readCurrentConfigForPolicyCheck.mockReturnValue(disabledTemplatesConfig);
      options.assertForwardCurrent?.();
      commitEffect();
    });

    await add(["--json"]);

    expect(commitEffect).not.toHaveBeenCalled();
    expect(output()).toMatchObject({ error: { code: "templates_labs_disabled" } });
  });

  it("requires explicit acknowledgement of a warned skill", async () => {
    const { root } = await cliTestHelpers.writePackageFixture(tempDirs);
    const warning = "This community skill requires review before installation.";
    const integrity = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    mocks.preflightTemplatePackage.mockResolvedValue({
      ok: true,
      action: "install",
      integrity,
      warning,
    });

    await add(["--json"], root);
    expect(output()).toMatchObject({
      error: { code: "clawhub_risk_acknowledgement_required" },
      warnings: [expect.objectContaining({ warning })],
    });
    expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();

    await add(["--acknowledge-clawhub-risk", "--json"], root);
    expect(mocks.applyTemplateAddPlanStateless).toHaveBeenCalledOnce();
    const consent = mocks.applyTemplateAddPlanStateless.mock.calls[0]?.[1]?.skillConsent;
    const reviewed = { ref: "@acme/demo-skill", version: "1.0.0", integrity, riskWarning: warning };
    expect(() => consent.assertApproved(reviewed)).not.toThrow();
    expect(() => consent.assertApproved({ ...reviewed, riskWarning: "changed" })).toThrow(
      /review.*again/i,
    );
  });

  it("does not apply Add before owning the target agent lease", async () => {
    const manifestPath = await writeManifest();
    const { promise: heldLease, resolve: releaseLease } = createDeferredCore();
    mocks.withOpenClawStateLease.mockImplementationOnce(async (_options, run) => {
      await heldLease;
      return await run({ assertOwned: mocks.leaseAssertOwned });
    });
    const pending = runCli(["templates", "add", manifestPath, "--json"]);
    try {
      await vi.waitFor(() => expect(mocks.withOpenClawStateLease).toHaveBeenCalledOnce());
      expect(mocks.withOpenClawStateLease).toHaveBeenCalledWith(
        expect.objectContaining({ scope: "core:agent-deletion", key: "demo-agent" }),
        expect.any(Function),
      );
      expect(mocks.applyTemplateAddPlanStateless).not.toHaveBeenCalled();
    } finally {
      releaseLease();
      await pending;
    }
    const [, options] = mocks.applyTemplateAddPlanStateless.mock.calls[0]!;
    options.assertCurrent();
    expect(mocks.leaseAssertOwned).toHaveBeenCalled();
  });

  it.for(["local", "registry"])(
    "wires %s Add into the same offline shared installer",
    async (source) => {
      await add(["--json"], source === "registry" ? (await registryFixture()).name : undefined);
      expect(mocks.runtime.error).not.toHaveBeenCalled();
      const [plan, options] = mocks.applyTemplateAddPlanStateless.mock.calls[0]!;
      expect(options.consentPlanIntegrity).toBe(plan.planIntegrity);
      expect(mocks.createLocalTemplateConversationAdapters).toHaveBeenCalledExactlyOnceWith({
        agentId: "demo-agent",
        assertCurrent: options.assertCurrent,
        signal: mocks.localSignal,
        runtime: expect.objectContaining({ log: expect.any(Function) }),
      });
      options.assertCurrent();
      expect(mocks.localAssertCurrent).toHaveBeenCalled();
      expect(mocks.leaseAssertOwned).toHaveBeenCalled();
      mocks.localAssertCurrent.mockImplementation(() => {
        throw new Error("offline custody lost");
      });
      expect(() => options.assertCurrent()).toThrow("offline custody lost");
      expect(options.prepareAgentSession).toBe(mocks.prepareAgentSession);
      expect(options.waitForAgentRuntime).toBe(mocks.waitForAgentRuntime);
      expect(options.onAgentReady).toBe(mocks.onAgentReady);
      expect(options.onSetupEvent).toBe(mocks.onSetupEvent);
      expect(options.cronGateway).toEqual(
        expect.objectContaining({
          add: expect.any(Function),
          enable: expect.any(Function),
          writeScratch: expect.any(Function),
        }),
      );
      const [conversationOptions] = mocks.createLocalTemplateConversationAdapters.mock.calls[0]!;
      conversationOptions.runtime.log("conversation output");
      options.runtime.log("conversation output");
      expect(logLines()).not.toContain("conversation output");
      expect(output()).toMatchObject({ status: "complete", agent: { finalId: "demo-agent" } });
    },
  );
});

async function registryFixture(
  failure?: "family" | "name" | "digest" | "version" | "trust" | "dependency" | "manifest",
) {
  const { root } = await cliTestHelpers.writePackageFixture(tempDirs);
  const manifestPath = join(root, "CLAW.md");
  const manifest = JSON.parse((await readFile(manifestPath, "utf8")).split("---")[1]!);
  if (failure === "dependency") {
    await mkdir(join(root, "template-scripts"));
    await writeFile(join(root, "template-scripts", "brief.py"), "print('brief')");
  } else {
    manifest.skills = [];
    manifest.plugins = [];
  }
  if (failure === "manifest") {
    manifest["evil\u202ekey\u009b31m"] = true;
  }
  await writeFile(manifestPath, `---\n${JSON.stringify(manifest)}\n---\n`);
  return await cliTestHelpers.mockRegistryPackage(
    tempDirs,
    root,
    failure === "dependency" || failure === "manifest" ? undefined : failure,
  );
}
