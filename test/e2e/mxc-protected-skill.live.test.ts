import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { expect, it, vi } from "vitest";
import mxc from "../../extensions/mxc/index.js";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { resolveSandboxSkillRuntimeInputs } from "../../src/agents/embedded-agent-runner/sandbox-skills.js";
import { preparePluginToolExecutionCapabilities } from "../../src/agents/plugin-tool-execution.js";
import {
  acquireOwner,
  createConfig,
} from "../../src/agents/sandbox/context-custody.test-support.js";
import {
  resolveSandboxContext,
  resolveSandboxContextBeforeStart,
} from "../../src/agents/sandbox/context.js";
import { attestInstalledSkills } from "../../src/agents/sandbox/installed-skills.js";
import { useSandboxRegistryState } from "../../src/agents/sandbox/registry.test-support.js";
import { buildSkillSnapshot } from "../../src/skills/loading/workspace-skill-prompt.js";
import { closeSkillsWatchers } from "../../src/skills/runtime/refresh.js";
import { writeSkill } from "../../src/skills/test-support/e2e-test-helpers.js";
import { CONFIG_DIR, pinConfigDir } from "../../src/utils.js";

const state = useSandboxRegistryState("mxc-protected-skill-");

it.runIf(parsePermissiveBooleanToken(process.env.OPENCLAW_E2E_MXC) === true)(
  "exposes only a protected installed skill through Windows MXC",
  async () => {
    expect(process.platform).toBe("win32");
    await using resources = new AsyncDisposableStack();
    const previousConfigDir = CONFIG_DIR;
    resources.defer(async () => {
      await closeSkillsWatchers(true);
      pinConfigDir({ OPENCLAW_STATE_DIR: previousConfigDir });
    });
    expect(pinConfigDir()).toBe(state.root);
    resources.use(acquireOwner(state.root));
    mxc.register(
      createTestPluginApi({
        id: "mxc",
        registerRuntimeLifecycle: (lifecycle) =>
          resources.defer(() => lifecycle.cleanup?.({ reason: "disable" })),
      }),
    );

    const name = "protected-probe";
    const workspace = path.join(state.root, "agent");
    const install = path.join(state.root, "skills", name);
    await fs.mkdir(workspace);
    await writeSkill({ dir: install, name, description: "Read an installed marker" });
    const projectOnly = "project-probe";
    await writeSkill({
      dir: path.join(workspace, "skills", projectOnly),
      name: projectOnly,
      description: "Workspace skill",
    });
    await fs.writeFile(path.join(install, "marker.txt"), "readonly fixture");
    const program = "protected-probe.exe";
    const fixture = fileURLToPath(new URL("../fixtures/mxc-protected-skill.rs", import.meta.url));
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    const buildDir = await fs.mkdtemp(path.join(state.root, "fixture-build-"));
    await promisify(execFile)(
      "rustc",
      [fixture, "--target", `${arch}-pc-windows-msvc`, "-o", program],
      { cwd: buildDir },
    );
    const compilerOutputs = (await fs.readdir(buildDir)).toSorted();
    await fs.copyFile(path.join(buildDir, program), path.join(install, program));
    const catalog = new Map([[name, ["SKILL.md", "marker.txt", program]]]);
    const reference = Buffer.alloc(11 * 1024, "x");
    for (let index = 1; index < 52; index++) {
      const sibling = `catalog-skill-${index}`;
      const dir = path.join(state.root, "skills", sibling);
      await writeSkill({ dir, name: sibling, description: "Catalog measurement fixture" });
      const expectedFiles = ["SKILL.md"];
      if (index <= 31) {
        await fs.writeFile(path.join(dir, "reference.txt"), reference);
        expectedFiles.push("reference.txt");
      }
      catalog.set(sibling, expectedFiles);
    }
    let sourceBytes = 0;
    let files = 0;
    for (const [skill, expectedFiles] of catalog) {
      const directory = path.join(state.root, "skills", skill);
      const entries = (await fs.readdir(directory)).toSorted();
      expect(entries, skill).toEqual(expectedFiles.toSorted());
      for (const file of entries) {
        const stat = await fs.lstat(path.join(directory, file));
        expect(stat.isFile(), `${skill}/${file}`).toBe(true);
        sourceBytes += stat.size;
        files++;
      }
    }
    expect(files).toBe(85);
    const installNames = [...catalog.keys()];
    const config = createConfig(
      {
        backend: "mxc",
        scope: "session",
        workspaceAccess: "none",
        workspaceRoot: path.join(state.root, "guests"),
      },
      { skills: { load: { watch: false } } },
    );
    const skillsSnapshot = await buildSkillSnapshot(workspace, {
      config,
      skillFilter: [...installNames, projectOnly],
    });
    const sandboxParams = {
      config,
      workspaceDir: workspace,
      sessionKey: "agent:probe:protected",
      skillsSnapshot,
    };
    async function openTurn(resolve = resolveSandboxContext) {
      const sandbox = await resolve(sandboxParams);
      if (!sandbox) {
        throw new Error("MXC sandbox was not created");
      }
      return sandbox;
    }
    function pluginCommand(sandbox: Awaited<ReturnType<typeof openTurn>>) {
      expect(sandbox.backend?.capabilities?.readOnlyResourceMounts).toBeUndefined();
      const prepared = resolveSandboxSkillRuntimeInputs({
        sandbox,
        skillsAnchorWorkspace: workspace,
        skillsSnapshot,
      });
      return preparePluginToolExecutionCapabilities({
        sandbox,
        skillsSnapshot: prepared.skillsSnapshot,
      })(() => {}).sandbox!;
    }
    async function readMarker(sandbox: Awaited<ReturnType<typeof openTurn>>) {
      const command = pluginCommand(sandbox);
      expect(command.installedSkillRoots).not.toHaveProperty(projectOnly);
      const directory = command.installedSkillRoots[name];
      expect(directory).toBe(path.join(sandbox.workspaceDir, "skills", name));
      const marker = path.join(directory!, "marker.txt");
      const argv = [path.join(directory!, program), marker];
      const result = await command.run({ argv });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("readonly fixture");
      expect(await fs.readFile(marker, "utf8")).toBe("readonly fixture");
      return { run: () => command.run({ argv }), marker };
    }
    const firstSetupStarted = performance.now();
    const firstTurn = await openTurn();
    const firstSetupMs = performance.now() - firstSetupStarted;
    try {
      expect(firstTurn.attestedSkills).toHaveLength(installNames.length);
    } finally {
      firstTurn[Symbol.dispose]?.();
    }
    const warmSetupStarted = performance.now();
    const sandbox = await openTurn(resolveSandboxContextBeforeStart);
    const warmSetupMs = performance.now() - warmSetupStarted;
    try {
      expect(sandbox.attestedSkills).toHaveLength(installNames.length);
      const start = performance.now();
      const installations = await attestInstalledSkills(sandbox, skillsSnapshot);
      const elapsedMs = performance.now() - start;
      expect(installations.map((entry) => entry.name).toSorted()).toEqual(installNames.toSorted());
      console.info(
        "mxc-protected-skill-registration",
        JSON.stringify({
          installations: installations.length,
          files,
          compilerOutputs,
          sourceBytes,
          firstSetupMs,
          warmSetupMs,
          elapsedMs,
        }),
      );
      const { run, marker } = await readMarker(sandbox);
      await fs.writeFile(marker, "operator replacement");
      await expect(run()).rejects.toThrow(
        "move the generated skills directory out of the sandbox workspace",
      );
      expect(await fs.readFile(path.join(install, "marker.txt"), "utf8")).toBe("readonly fixture");
    } finally {
      sandbox[Symbol.dispose]?.();
    }
    using warning = vi.spyOn(console, "warn");
    const stale = await openTurn(resolveSandboxContextBeforeStart);
    try {
      const roots = pluginCommand(stale).installedSkillRoots;
      expect(roots[name]).toBeUndefined();
      expect(Object.keys(roots)).toHaveLength(installNames.length - 1);
      expect(roots["catalog-skill-1"]).toBe(
        path.join(stale.workspaceDir, "skills", "catalog-skill-1"),
      );
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining(`Withholding installed skill "${name}".`),
      );
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("move the generated skills directory out of the sandbox workspace"),
      );
    } finally {
      stale[Symbol.dispose]?.();
    }
    const preserved = path.join(state.root, "previous-synchronized-skills");
    await fs.rename(path.join(sandbox.workspaceDir, "skills"), preserved);
    const recovered = await openTurn(resolveSandboxContextBeforeStart);
    try {
      await readMarker(recovered);
      expect(await fs.readFile(path.join(preserved, name, "marker.txt"), "utf8")).toBe(
        "operator replacement",
      );
    } finally {
      recovered[Symbol.dispose]?.();
    }
  },
  120_000,
);
