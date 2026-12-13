import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  buildGatewayTemplateAddPlan,
  projectGatewayTemplateAddPlan,
  type GatewayTemplateAddPlanningContext,
} from "./gateway-add-plan.js";
import { plansMatchAcrossSourceRoots } from "./gateway-plan-projection.js";
import { buildTemplateAddPlan } from "./lifecycle.js";
import { readTemplateManifestFile } from "./reader.js";
import type { TemplateReadResult } from "./types.js";

const preflightTemplatePackage = vi.hoisted(() =>
  vi.fn(async () => ({ ok: false, code: "fixture" })),
);
// mock-isolation: Package preflight is fixed to test agent-ID allocation without network access.
vi.mock("./packages.js", () => ({ preflightTemplatePackage }));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

async function readFixture(
  name = "workspace-agent",
): Promise<Extract<TemplateReadResult, { ok: true }>> {
  const source = await readTemplateManifestFile(
    path.resolve(`src/templates/fixtures/${name}/CLAW.md`),
  );
  if (!source.ok) {
    throw new Error(JSON.stringify(source.diagnostics));
  }
  return source;
}

const trust = {
  riskAcknowledgementRequired: false,
  trustRecord: {
    clawhubTrustDisposition: "clean" as const,
    clawhubTrustCheckedAt: "2026-09-30T00:00:00.000Z",
  },
};

async function readGatewayPackageFixture(
  name = "workspace-agent",
): Promise<Extract<TemplateReadResult, { ok: true }>> {
  const source = await readFixture(name);
  return {
    ...source,
    source: {
      ...source.source,
      kind: "package",
      name: "@openclaw/gateway-plan-fixture",
      integrityKind: "artifact",
    },
  };
}

const buildPlan = (
  source: Extract<TemplateReadResult, { ok: true }>,
  config: GatewayTemplateAddPlanningContext["config"] = { agents: { entries: {} } },
  agentId?: string,
) => buildGatewayTemplateAddPlan(source, { config, agentId, sourceMcpServers: {} });

describe("Gateway Template Add plan", () => {
  it("names the conflicting MCP server without including its local settings in the blocker", async () => {
    const source = await readGatewayPackageFixture("incident-response");
    const config = { agents: { entries: {} } };
    const plan = await buildGatewayTemplateAddPlan(source, {
      config,
      sourceMcpServers: { statuspage: { command: "local-server" } },
    });
    expect(projectGatewayTemplateAddPlan(plan, source, trust, config).blockers).toContainEqual({
      code: "mcp_server_collision",
      path: "$.mcpServers.statuspage",
      message:
        'MCP server "statuspage" already exists. Use matching settings or a different server name in the Template.',
    });
  });

  it("does not load host MCP configuration for a Template with no MCP declarations", async () => {
    const source = await readGatewayPackageFixture();
    source.manifest = { ...source.manifest, mcpServers: {} };
    const loadMcp = vi.fn(async () => ({}));
    const plan = await buildGatewayTemplateAddPlan(source, {
      config: { agents: { entries: {} } },
      sourceMcpServers: loadMcp,
    });
    expect(plan.blockers).toEqual([]);
    expect(loadMcp).not.toHaveBeenCalled();
  });

  it("loads current authored MCP configuration when the Template declares MCP", async () => {
    const source = await readGatewayPackageFixture();
    source.manifest = {
      ...source.manifest,
      mcpServers: { fixture: { command: "fixture-server" } },
    };
    const loadMcp = vi.fn(async () => ({ fixture: { command: "fixture-server" } }));
    const plan = await buildGatewayTemplateAddPlan(source, {
      config: { agents: { entries: {} } },
      sourceMcpServers: loadMcp,
    });
    expect(loadMcp).toHaveBeenCalledTimes(1);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({
        kind: "mcpServer",
        id: "fixture",
        action: "configure",
        details: { command: "fixture-server", expectedState: "present-exact", prerequisites: [] },
      }),
    );
  });

  it("compares relocated plan paths without treating sibling paths as source contents", () => {
    const previewRoot = path.resolve("preview-template");
    const persistedRoot = path.resolve("persisted-template");
    const external = path.resolve("external-template");
    const plan = (root: string, outside = external) => ({
      planIntegrity: root,
      paths: [root, { file: path.join(root, "nested", "asset"), outside }],
      relative: "nested/asset",
      scalar: [null, 7, true],
    });
    expect(
      plansMatchAcrossSourceRoots({
        preview: plan(previewRoot),
        previewRoot,
        persisted: plan(persistedRoot),
        persistedRoot,
      }),
    ).toBe(true);
    expect(
      plansMatchAcrossSourceRoots({
        preview: plan(previewRoot, `${previewRoot}-sibling`),
        previewRoot,
        persisted: plan(persistedRoot, `${persistedRoot}-sibling`),
        persistedRoot,
      }),
    ).toBe(false);
  });

  it.each([
    [3, 4],
    [10, 11],
  ])("allocates copy %i's successor %i without filling gaps", async (last, next) => {
    const stateDir = tempDirs.make("openclaw-templates-numbered-add-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const source = await readFixture();
    const config = {
      agents: {
        entries: {
          "workspace-agent": { name: "Workspace Agent" },
          [`workspace-agent-${last}`]: { name: `Workspace Agent ${last}` },
        },
      },
    };
    const plan = await buildPlan(source, config);
    const pinned = await buildPlan(source, config, plan.agent.finalId);
    expect(plan).toMatchObject({
      agent: {
        finalId: `workspace-agent-${next}`,
        config: { name: `Workspace Agent ${next}` },
        workspace: path.join(stateDir, `workspace-workspace-agent-${next}`),
      },
      blockers: [],
    });
    expect(pinned.planIntegrity).toBe(plan.planIntegrity);
  });

  it.each([
    ["its identity name", { identity: { name: "Workspace" } }, "Workspace 2"],
    ["no name", {}, undefined],
  ] as const)("names a copy of a Template without agent.name from %s", async (_, naming, name) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-templates-unnamed-copy-"));
    const fixture = await readFixture();
    const source = {
      ...fixture,
      manifest: { ...fixture.manifest, agent: { id: "workspace-agent", ...naming } },
    };
    const plan = await buildPlan(source, { agents: { entries: { "workspace-agent": {} } } });
    expect(plan.agent.finalId).toBe("workspace-agent-2");
    expect(plan.agent.config.name).toBe(name);
  });

  it("uses the canonical planner and keeps source paths out of reviewed facts", async () => {
    const source = await readGatewayPackageFixture();
    const config = { agents: { entries: {} } };
    const plan = await buildPlan(source, config, "template-gateway-add-fixture");
    const projected = projectGatewayTemplateAddPlan(plan, source, trust, config);

    expect(plan.actions.filter((action) => action.kind === "workspaceFile")).toHaveLength(2);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({
        kind: "cronJob",
        id: "$portable-heartbeat",
        scratch:
          "# Incident Heartbeat\n\nCheck active incidents, unresolved owners, and overdue status updates.\n",
      }),
    );
    expect(projected).toMatchObject({
      operation: "add",
      target: { agentId: "template-gateway-add-fixture" },
      pluginReviews: [],
      riskAcknowledgementRequired: false,
    });
    expect(JSON.stringify(projected)).not.toContain(source.source.packageRoot);
    expect(JSON.stringify(projected)).not.toContain("sourcePath");
  });

  it("returns a blocked preview when the requested agent ID already exists", async () => {
    const source = await readGatewayPackageFixture();
    const config = { agents: { entries: { "template-gateway-add-fixture": {} } } };
    const plan = await buildPlan(source, config, "template-gateway-add-fixture");
    expect(plan.blockers).toContainEqual(expect.objectContaining({ code: "agent_id_collision" }));

    const projected = projectGatewayTemplateAddPlan(plan, source, trust, config);
    expect(projected).toMatchObject({
      target: { agentId: "template-gateway-add-fixture" },
      blockers: expect.arrayContaining([
        expect.objectContaining({ code: "agent_id_collision" }),
        expect.objectContaining({ code: "configured_access_unavailable" }),
      ]),
    });
    expect(projected.configuredAccess).toBeUndefined();
  });

  it("rejects a reserved system agent ID like agents add", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-templates-reserved-add-"));
    const fixture = await readFixture();
    const reserved = expect.objectContaining({ code: "reserved_agent_id" });

    const declared = await buildPlan({
      ...fixture,
      manifest: { ...fixture.manifest, agent: { ...fixture.manifest.agent, id: "openclaw" } },
    });
    expect(declared.agent.finalId).toBe("openclaw");
    expect(declared.blockers).toContainEqual(reserved);

    const pinned = await buildPlan(fixture, undefined, "crestodian");
    expect(pinned.blockers).toContainEqual(reserved);
    expect(pinned.actions).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "crestodian", blocked: true }),
    );
  });

  it("preflights plugin grants with the config that Add will install under", async () => {
    const source = await readFixture("incident-response");
    const config = {
      plugins: { entries: { "plugin-pager-duty": { hooks: { allowConversationAccess: true } } } },
    };
    await buildPlan(source, config, "template-gateway-plugin-config-fixture");
    expect(preflightTemplatePackage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "plugin" }),
      expect.any(String),
      { config, packageRoot: source.source.packageRoot },
    );
  });

  it.each(["empty", "explicit-main", "implicit-main"] as const)(
    "keeps a new Template outside the default workspace (%s)",
    async (mode) => {
      const stateDir = path.join(
        realpathSync(os.tmpdir()),
        "openclaw-templates-gateway-default-root",
      );
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      const mainWorkspace = path.join(stateDir, "workspace");
      const config =
        mode === "empty"
          ? undefined
          : {
              agents: {
                defaults: { workspace: mainWorkspace },
                ...(mode === "explicit-main"
                  ? { entries: { main: { workspace: mainWorkspace } } }
                  : {}),
              },
            };
      const plan = await buildPlan(
        await readFixture(),
        config,
        "template-gateway-state-root-fixture",
      );
      expect(plan.agent.workspace).toBe(
        path.join(stateDir, "workspace-template-gateway-state-root-fixture"),
      );
      expect(plan.blockers.map((blocker) => blocker.code)).not.toContain("workspace_collision");
    },
  );

  it("reviews a fresh sibling when Remove retained the previous workspace", async () => {
    const stateDir = tempDirs.make("openclaw-templates-gateway-readd-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const retained = path.join(stateDir, "workspace-workflow-operator");
    mkdirSync(retained);
    writeFileSync(path.join(retained, "USER.md"), "retained operator note");
    const source = await readGatewayPackageFixture();
    const config = { agents: { entries: {} } };

    const plan = await buildPlan(source, config, "workflow-operator");
    const projected = projectGatewayTemplateAddPlan(plan, source, trust, config);

    expect(plan.agent.workspace).toBe(`${retained}-2`);
    expect(plan.blockers.map((blocker) => blocker.code)).not.toContain("workspace_collision");
    expect(projected.target.workspace).toBe(`${retained}-2`);
    expect(readFileSync(path.join(retained, "USER.md"), "utf8")).toBe("retained operator note");
  });

  it.each(
    (["physical", "parent", "chain", "direct"] as const).flatMap((alias) =>
      ["none", "same", "parent", "child"].map((owner) => ({ alias, owner })),
    ),
  )(
    "preserves admitted workspace identity through $alias with $owner ownership",
    async ({ alias, owner }) => {
      const root = realpathSync(tempDirs.make("openclaw-templates-gateway-admitted-"));
      const physicalRoot = path.join(root, "physical");
      const workspace = path.join(physicalRoot, "workspace");
      mkdirSync(workspace, { recursive: true });
      const parentAlias = path.join(root, "parent");
      const chainAlias = path.join(root, "chain");
      const directAlias = path.join(root, "direct");
      symlinkSync(physicalRoot, parentAlias, "dir");
      symlinkSync(parentAlias, chainAlias, "dir");
      symlinkSync(workspace, directAlias, "dir");
      const aliases = {
        physical: workspace,
        parent: path.join(parentAlias, "workspace"),
        chain: path.join(chainAlias, "workspace"),
        direct: directAlias,
      };
      const marker = Buffer.from("keep this operator note unchanged\n");
      const markerPath = path.join(workspace, "operator-note.txt");
      writeFileSync(markerPath, marker);
      const foreignWorkspace =
        owner === "same"
          ? workspace
          : owner === "parent"
            ? physicalRoot
            : path.join(workspace, "owned");
      const source = await readGatewayPackageFixture();
      const config: GatewayTemplateAddPlanningContext["config"] = {
        agents: { entries: owner === "none" ? {} : { other: { workspace: foreignWorkspace } } },
      };
      const build = (admittedWorkspace: string) =>
        buildGatewayTemplateAddPlan(source, {
          config,
          agentId: "workflow-operator",
          admittedWorkspace,
          sourceMcpServers: {},
        });
      const canonical = await build(workspace);
      const plan = alias === "physical" ? canonical : await build(aliases[alias]);

      expect(plan.agent.workspace).toBe(workspace);
      expect(plan.blockers.map((blocker) => blocker.code)).toEqual(
        owner === "none" ? [] : ["workspace_collision"],
      );
      const writes = plan.actions.filter(
        (action) => action.kind === "workspace" || action.kind === "workspaceFile",
      );
      expect(writes.length).toBeGreaterThan(1);
      for (const action of writes) {
        expect(action.blocked).toBe(owner !== "none");
      }
      if (owner === "none") {
        expect(plan.actions.filter((action) => action.blocked)).toEqual([]);
      }
      if (alias !== "physical") {
        expect(plan.planIntegrity).toBe(canonical.planIntegrity);
      }
      expect(readdirSync(workspace)).toEqual(["operator-note.txt"]);
      expect(readFileSync(markerPath)).toEqual(marker);
    },
  );

  it.each([
    [2, 3],
    [1024, 1025],
  ])("skips %i occupied workspaces and selects sibling %i", async (occupied, next) => {
    const stateDir = tempDirs.make("openclaw-templates-gateway-siblings-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const base = path.join(stateDir, "workspace-workflow-operator");
    for (let index = 1; index <= occupied; index += 1) {
      mkdirSync(index === 1 ? base : `${base}-${index}`);
    }
    const plan = await buildPlan(await readFixture(), undefined, "workflow-operator");
    expect(plan.agent.workspace).toBe(`${base}-${next}`);
    expect(plan.blockers.map((blocker) => blocker.code)).not.toContain("workspace_collision");
  });

  it("skips a sibling claimed by another configured agent even when absent on disk", async () => {
    const stateDir = tempDirs.make("openclaw-templates-gateway-agent-sibling-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const base = path.join(stateDir, "workspace-workflow-operator");
    mkdirSync(base);
    const source = await readFixture();

    const plan = await buildPlan(
      source,
      { agents: { entries: { researcher: { workspace: `${base}-2` } } } },
      "workflow-operator",
    );

    expect(plan.agent.workspace).toBe(`${base}-3`);
    expect(plan.blockers.map((blocker) => blocker.code)).not.toContain("workspace_collision");
  });

  it("changes plan integrity when the reviewed sibling becomes occupied", async () => {
    const stateDir = tempDirs.make("openclaw-templates-gateway-sibling-drift-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const base = path.join(stateDir, "workspace-workflow-operator");
    mkdirSync(base);
    const source = await readGatewayPackageFixture();
    const config = { agents: { entries: {} } };
    const reviewed = await buildPlan(source, config, "workflow-operator");
    const reviewedProjection = projectGatewayTemplateAddPlan(reviewed, source, trust, config);

    mkdirSync(`${base}-2`);
    const current = await buildPlan(source, config, "workflow-operator");
    const currentProjection = projectGatewayTemplateAddPlan(current, source, trust, config);

    expect(reviewedProjection.target.workspace).toBe(`${base}-2`);
    expect(currentProjection.target.workspace).toBe(`${base}-3`);
    expect(currentProjection.planIntegrity).not.toBe(reviewedProjection.planIntegrity);
  });

  it("keeps an explicitly configured workspace for a blocked agent", async () => {
    const stateDir = path.join(
      realpathSync(os.tmpdir()),
      "openclaw-templates-gateway-explicit-root",
    );
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const source = await readFixture();
    const mainWorkspace = path.join(stateDir, "workspace");
    const explicitWorkspace = path.join(mainWorkspace, "existing-agent");
    const plan = await buildGatewayTemplateAddPlan(source, {
      config: {
        agents: {
          defaults: { workspace: mainWorkspace },
          entries: {
            main: { workspace: mainWorkspace },
            "existing-agent": { workspace: explicitWorkspace },
          },
        },
      },
      agentId: "existing-agent",
      sourceMcpServers: {},
    });

    expect(plan.agent.workspace).toBe(explicitWorkspace);
    expect(plan.blockers.map((blocker) => blocker.code)).toContain("agent_id_collision");
    expect(plan.blockers.map((blocker) => blocker.code)).toContain("workspace_collision");
  });

  it.each(["is inside", "contains"] as const)(
    "blocks a new workspace that %s an existing agent workspace",
    async (relationship) => {
      const source = await readFixture();
      const workspace = path.join(
        realpathSync(os.tmpdir()),
        "openclaw-templates-gateway-deep-overlap",
      );
      const nested = path.join(workspace, "nested-agent");
      const plan = await buildTemplateAddPlan({
        manifest: source.manifest,
        source: source.source,
        context: {
          workspace: relationship === "is inside" ? nested : workspace,
          existingWorkspacePaths: [relationship === "is inside" ? workspace : nested],
        },
      });

      expect(plan.blockers).toContainEqual(
        expect.objectContaining({
          code: "workspace_collision",
          message: expect.stringContaining("overlaps an existing agent workspace"),
        }),
      );
      expect(plan.actions).toContainEqual(
        expect.objectContaining({ kind: "workspace", blocked: true }),
      );
    },
  );

  it.each([
    [
      "pager-duty",
      'Plugin "pager-duty" is not in plugins.allow. Add "pager-duty" to plugins.allow, then add this Template again.',
    ],
    [
      undefined,
      "This plugin is disabled. Enable it in Plugins; reinstall it there first if needed.",
    ],
  ])(
    "reviews a plugin blocked by plugins.allow with its runtime id (%s)",
    async (allowlistPluginId, message) => {
      const source = await readGatewayPackageFixture("incident-response");
      const config = { agents: { entries: {} }, plugins: { allow: ["other-plugin"] } };
      const plan = await buildGatewayTemplateAddPlan(source, {
        config,
        sourceMcpServers: {},
        packagePreflight: async () => ({
          ok: false,
          code: "plugin_disabled",
          message: "Local preview detail /tmp/source/plugins/pager-duty",
          ...(allowlistPluginId ? { allowlistPluginId } : {}),
        }),
      });
      const projected = projectGatewayTemplateAddPlan(plan, source, trust, config);

      expect(projected.blockers).toContainEqual({
        code: "plugin_disabled",
        path: "$.plugins[0]",
        message,
      });
      expect(JSON.stringify(projected.blockers)).not.toContain("/tmp/source");
    },
  );

  it("reviews configured access and recurring work without exposing source secrets", async () => {
    const source = await readGatewayPackageFixture("incident-response");
    source.manifest.agent.tools = {
      allow: ["read", "write", "web_fetch"],
      deny: ["exec", "browser"],
    };
    const config = { agents: { entries: {} } };
    const plan = await buildGatewayTemplateAddPlan(source, {
      config,
      sourceMcpServers: {},
      packagePreflight: async () => ({
        ok: false,
        code: "test_unavailable",
        message: "Package install is unavailable in this preview test.",
      }),
    });
    const projected = projectGatewayTemplateAddPlan(plan, source, trust, config);

    expect(projected.configuredAccess).toMatchObject({
      coverage: "configuration-only",
      desired: {
        tools: {
          allowed: expect.arrayContaining(["read", "write", "web_fetch"]),
          excluded: expect.arrayContaining(["exec", "browser"]),
        },
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" },
        heartbeat: { enabled: false, intervalMs: null },
      },
    });
    expect(projected.scheduledJobs).toEqual({
      coverage: "package-declarations",
      jobs: [
        {
          id: "$portable-heartbeat",
          action: "schedule",
          blocked: false,
          proposed: {
            enabled: true,
            schedule: { everyMs: 1_800_000 },
            session: "isolated",
            delivery: "owner",
            message: expect.stringContaining("Review your automation scratch checklist"),
            messageDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          },
        },
        {
          id: "heartbeat-summary",
          action: "schedule",
          blocked: false,
          proposed: {
            enabled: true,
            schedule: { cron: "0 * * * *", timezone: "UTC" },
            session: "isolated",
            delivery: "none",
            message: "Review active incidents and prepare a concise status summary.",
            messageDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          },
        },
      ],
    });
    // The source document keeps public env references; reviewed facts disclose only names.
    expect(projected.manifestDisclosure?.source.packageName).toBe("@openclaw/gateway-plan-fixture");
    expect(projected.manifestDisclosure?.manifestJson).toContain("${STATUSPAGE_TOKEN}");
    const response = JSON.stringify({ ...projected, manifestDisclosure: undefined });
    expect(response).not.toContain(source.source.packageRoot);
    expect(response).toContain('"sourceName":"STATUSPAGE_TOKEN"');
    expect(response).not.toContain("${STATUSPAGE_TOKEN}");
    expect(response).toContain("Review active incidents");

    const changed = projectGatewayTemplateAddPlan(plan, source, trust, {
      ...config,
      tools: { deny: ["web_fetch"] },
    });
    expect(changed.configuredAccess?.desired?.tools.excluded).toContain("web_fetch");
    expect(changed.planIntegrity).not.toBe(projected.planIntegrity);
  });
});
