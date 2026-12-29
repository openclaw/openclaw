import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { finalizeAgentToolAvailability } from "../../agents/agent-tool-availability.js";
import { readCodeModeSkill, resolveCodeModeSkills } from "../../agents/code-mode-skills.js";
import {
  remapExplicitSkillSelectionPath,
  remapSkillReferencePaths,
  resolveSandboxSkillRuntimeInputs,
} from "../../agents/embedded-agent-runner/sandbox-skills.js";
import { preparePluginHarnessSkills } from "../../agents/embedded-agent-runner/skill-runtime.js";
import { bindHostSkillCatalog } from "../../agents/harness/host-skills.js";
import { withSessionSkillResources } from "../../agents/session-placement-skill-resources.js";
import { createAgentToolsSandboxContext } from "../../agents/test-helpers/agent-tools-sandbox-context.js";
import { createInstalledSkillTools } from "../../agents/tools/installed-skill-tools.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import {
  expandExplicitSkillReferences,
  skillCommandsToExplicitSelections,
} from "../../skills/discovery/chat-command-invocation.js";
import { buildWorkspaceSkillCommandSpecs } from "../../skills/discovery/command-specs.js";
import { recordExplicitSkillSelectionFileHost } from "../../skills/discovery/skill-command-provenance.js";
import {
  readInstalledClawHubSkillFiles,
  recordClawHubSkillInstall,
} from "../../skills/lifecycle/clawhub-store.js";
import { formatSkillsCompactForPrompt } from "../../skills/loading/skill-contract.js";
import {
  loadSkillRootRecords,
  loadWorkspaceSkillSourceEntries,
} from "../../skills/loading/skill-root-loader.js";
import { loadWorkspaceSkills } from "../../skills/loading/workspace-skill-loader.js";
import { buildSkillSnapshot } from "../../skills/loading/workspace-skill-prompt.js";
import { readWorkspaceSkillSources } from "../../skills/loading/workspace-skill-source-reader.js";
import { resolveWorkspaceSkillSourcePlan } from "../../skills/loading/workspace-skill-sources.js";
import { resolveSkillEnvFromSnapshot } from "../../skills/runtime/env-overrides.js";
import { closeSkillsWatchers } from "../../skills/runtime/refresh.js";
import {
  readSkillResourceFiles,
  resolveExplicitSkillResource,
} from "../../skills/runtime/resources.js";
import { recordSkillFileHost } from "../../skills/skill-file-host.js";
import { resolveSkillReadPath } from "../../skills/workspace-skill-read-path.js";
import { transferSkillResources } from "./skill-resource-transfer.js";
import {
  createNodeCarrier,
  NODE_WORKER_WORKSPACE_STDIN_MAX_BYTES as INPUT_LIMIT,
} from "./skill-resource-transfer.test-support.js";
import type { WorkerWorkspaceTunnelHandle } from "./tunnel-contract.js";
import { captureWorkspaceManifest } from "./workspace-manifest-worker.js";
import { WORKER_ATTACHMENT_DIRECTORY_PREFIX } from "./workspace-path-exclusions.js";

const temps = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeSkillsWatchers(true);
    cleanup();
  }),
);
const tunnel: Pick<WorkerWorkspaceTunnelHandle, "runWorkspaceCommand"> = {
  runWorkspaceCommand: async (command) => {
    command.assertCurrent?.();
    return new Promise((resolve, reject) => {
      const child = spawn(command.argv[0]!, command.argv.slice(1), {
        stdio: "pipe",
        signal: command.signal,
      });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (bytes) => {
        stdout += bytes;
      });
      child.stderr.on("data", (bytes) => {
        stderr += bytes;
      });
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({ stdout, stderr, code, termination: "exit", signal: null, killed: false }),
      );
      child.stdin.end(command.input);
    });
  },
};

function trackAllocation<T>(carrier: T): T & { allocated: string | undefined; writes: number } {
  return { ...carrier, allocated: undefined, writes: 0 };
}

async function createCarrier(kind = "ssh") {
  return trackAllocation(
    kind === "node"
      ? await createNodeCarrier(temps.make("skill-resource-node-"))
      : { ...tunnel, workspace: await fs.realpath(temps.make("skill-resource-ssh-")) },
  );
}

type TransferOptions = Parameters<typeof transferSkillResources>[0];
type Command = Parameters<WorkerWorkspaceTunnelHandle["runWorkspaceCommand"]>[0];
type CommandResult = Awaited<ReturnType<WorkerWorkspaceTunnelHandle["runWorkspaceCommand"]>>;
type Interception = {
  before?: (command: Command, op: string) => Command | Promise<Command>;
  after?: (result: CommandResult, op: string) => CommandResult | Promise<CommandResult>;
};
type Carrier = Awaited<ReturnType<typeof createCarrier>>;
function transfer(
  carrier: Carrier,
  snapshot?: TransferOptions["snapshot"],
  options: Partial<TransferOptions> & Interception = {},
) {
  const { before, after, ...params } = options;
  return transferSkillResources({
    snapshot,
    tunnel: {
      runWorkspaceCommand: async (command) => {
        const { op, directory } = JSON.parse(command.input!);
        carrier.writes += Number(op === "write");
        const result = await carrier.runWorkspaceCommand(
          before ? await before(command, op) : command,
        );
        if (op === "init") {
          carrier.allocated = path.join(carrier.workspace, directory);
        }
        return after ? after(result, op) : result;
      },
    },
    remoteWorkspaceDir: carrier.workspace,
    assertCurrent: () => {},
    ...params,
  });
}

const expectMissing = (file: string) =>
  expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
const readText = (directory: string, file: string) =>
  fs.readFile(path.join(directory, file), "utf8");
const readBinary = (directory: string) => fs.readFile(path.join(directory, "data.bin"));
const prependScript = (command: Command, script: string): Command => ({
  ...command,
  argv: [...command.argv.slice(0, 2), script + command.argv[2], ...command.argv.slice(3)],
});
const directoryLink = process.platform === "win32" ? "junction" : "dir";
function placementClaim(error = new Error("placement retired")) {
  const controller = new AbortController();
  return {
    retire: () => controller.abort(error),
    assertCurrent: () => controller.signal.throwIfAborted(),
  };
}

async function fixture(kind = "ssh", binarySize = 150000) {
  return { ...(await createSource(binarySize)), carrier: await createCarrier(kind) };
}

async function writeFile(root: string, name: string, bytes: string | Uint8Array, mode?: number) {
  const target = path.join(root, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes, { mode });
}

async function withResources(
  resources: Awaited<ReturnType<typeof transferSkillResources>>,
  check: (
    resources: NonNullable<Awaited<ReturnType<typeof transferSkillResources>>>,
    remote: string,
  ) => Promise<void>,
) {
  expect(resources).toBeDefined();
  try {
    await check(resources!, resources!.mounts[0]!.containerPath);
  } finally {
    await resources?.cleanup();
  }
}

function resourceCatalog(
  resources: NonNullable<Awaited<ReturnType<typeof transferSkillResources>>>,
  containerWorkdir: string,
) {
  const sandbox = {
    ...createAgentToolsSandboxContext({ workspaceDir: "/unreadable/gateway", containerWorkdir }),
    backendId: "node" as const,
    readOnlyResourceMounts: resources.mounts,
  };
  const catalogOptions = {
    snapshot: resources.snapshot,
    workspaceDir: sandbox.workspaceDir,
    sandbox,
    readable: true,
    assertCurrent: () => {},
  };
  return { sandbox, catalogOptions, getCatalog: bindHostSkillCatalog(catalogOptions) };
}

async function createSource(binarySize = 150000) {
  const workspace = await fs.realpath(temps.make("remote-skill-source-"));
  const baseDir = path.join(workspace, "skills", "source");
  const filePath = path.join(baseDir, "SKILL.md");
  await writeFile(baseDir, "SKILL.md", "---\ndescription: Transfer\n---\n# Resources\n");
  const binary = Buffer.alloc(binarySize, 129);
  await writeFile(baseDir, "data.bin", binary);
  await writeFile(baseDir, "scripts/check.sh", "#!/bin/sh\nprintf ready\n", 0o700);
  const entries = loadWorkspaceSkills(workspace, { workspaceOnly: true });
  const snapshot = await buildSkillSnapshot(workspace, { entries });
  return { workspace, filePath, binary, snapshot };
}

async function createStaleSource(sameNamedNode = false) {
  const source = await createSource();
  const staleBaseDir = path.join(source.workspace, "skills", "stale");
  await writeFile(staleBaseDir, "SKILL.md", "---\ndescription: Stale resource\n---\n# Stale\n");
  const snapshot = sameNamedNode
    ? await buildSkillSnapshot(source.workspace, {
        entries: loadWorkspaceSkills(source.workspace, { workspaceOnly: true }),
      })
    : source.snapshot;
  const sourceSkill = snapshot.resolvedSkills?.[0];
  expect(sourceSkill).toBeDefined();
  snapshot.resolvedSkills!.push({
    ...(sameNamedNode ? structuredClone(sourceSkill!) : sourceSkill!),
    name: "stale",
    filePath: path.join(staleBaseDir, "SKILL.md"),
    baseDir: staleBaseDir,
  });
  snapshot.skills.push({
    name: "stale",
    skillKey: "stale",
    ...(!sameNamedNode && { primaryEnv: "STALE_SKILL_API_KEY" }),
  });
  if (sameNamedNode) {
    snapshot.resolvedSkills!.push({
      ...structuredClone(sourceSkill!),
      name: "stale",
      filePath: "node://worker/skills/stale/SKILL.md",
      baseDir: "node://worker/skills/stale",
    });
  } else {
    snapshot.prompt = formatSkillsCompactForPrompt(snapshot.resolvedSkills!);
  }
  await fs.rm(staleBaseDir, { recursive: true });
  await fs.symlink(path.join(source.workspace, "missing-stale-target"), staleBaseDir, "dir");
  return snapshot;
}

async function expectRejectedResourceRequest(
  carrier: string,
  mutate: (input: string) => string,
  message = "Skill resource transfer failed",
) {
  const { snapshot } = await createSource(16);
  const transport = await createCarrier(carrier);
  let injected = false;
  await expect(
    transfer(transport, snapshot, {
      before: (command, op) => {
        if (op !== "write" || injected) {
          return command;
        }
        injected = true;
        return { ...command, input: mutate(command.input!) };
      },
    }),
  ).rejects.toThrow(message);
  expect(injected).toBe(true);
  await expectMissing(transport.allocated!);
}

it.each(["prompt", "discovery"])(
  "shares delivered paired-node %s instructions with search and read",
  async (mode) => {
    const { workspace, filePath } = await createSource(16);
    const legacyDirectory = path.join(workspace, "skills", "legacy-reviewer");
    const legacyFile = path.join(legacyDirectory, "skills.md");
    const legacyCompanion = path.join(legacyDirectory, "reference.txt");
    const legacyInstructions =
      "---\nname: legacy-reviewer\ndescription: Legacy review\n---\n## Usage\nRead reference.txt.\n";
    await writeFile(legacyDirectory, "skills.md", legacyInstructions);
    await writeFile(legacyDirectory, "reference.txt", "Legacy companion");
    await recordClawHubSkillInstall({
      workspaceDir: workspace,
      skillDir: legacyDirectory,
      origin: {
        version: 1,
        registry: "https://registry.example.test",
        slug: "legacy-reviewer",
        installedVersion: "1.0.0",
        installedAt: 1,
        ...(await readInstalledClawHubSkillFiles({ skillDir: legacyDirectory })),
      },
    });
    const agentsDir = path.join(workspace, "agents");
    const reviewerFile = path.join(agentsDir, "reviewer.md");
    const manualRoot = path.join(workspace, "manual-real");
    const manualAlias = path.join(workspace, "manual-alias");
    const manualFile = path.join(manualAlias, "manual.md");
    const manualDirectory = path.join(manualAlias, "manual-directory");
    const manualDirectoryFile = path.join(manualDirectory, "SKILL.md");
    const reviewer = "---\ndescription: Review changes\n---\nReviewer instructions.\n";
    const manual =
      "---\ndescription: Manual review\nuser-invocable: true\ndisable-model-invocation: true\n---\nManual instructions.\n";
    const manualDirectoryContent =
      "---\nname: manual-directory\ndescription: Manual directory\nuser-invocable: true\ndisable-model-invocation: true\n---\nManual directory instructions.\n";
    await writeFile(agentsDir, "reviewer.md", reviewer);
    await writeFile(manualRoot, "manual.md", manual);
    await writeFile(manualRoot, "manual-directory/SKILL.md", manualDirectoryContent);
    await writeFile(manualRoot, "manual-directory/guide.txt", "Manual directory companion");
    await fs.symlink(manualRoot, manualAlias, directoryLink);
    const canonicalManualFile = await fs.realpath(manualFile);
    const canonicalDirectoryFile = await fs.realpath(manualDirectoryFile);
    const entries = [
      ...[
        ...loadWorkspaceSkillSourceEntries(
          resolveWorkspaceSkillSourcePlan(workspace, { workspaceOnly: true }),
        ),
        ...loadSkillRootRecords({ dir: reviewerFile, source: "openclaw-extra", markdown: true }),
      ].map((entry) =>
        Object.assign({}, entry, {
          skill: recordSkillFileHost(Object.assign({}, entry.skill), "gateway"),
        }),
      ),
      ...loadSkillRootRecords({ dir: manualFile, source: "openclaw-extra", markdown: true }),
      ...loadSkillRootRecords({ dir: manualDirectory, source: "openclaw-extra" }),
    ];
    const snapshot = await buildSkillSnapshot(workspace, { entries });
    const commands = buildWorkspaceSkillCommandSpecs(workspace, { entries });
    const selections = skillCommandsToExplicitSelections(
      ["reviewer", "manual", "manual-directory"].map((name) => {
        const command = commands.find((entry) => entry.skillName === name);
        expect(command).toBeDefined();
        return command!;
      }),
    );
    expect(selections.map((selection) => selection.path)).toEqual([
      reviewerFile,
      canonicalManualFile,
      canonicalDirectoryFile,
    ]);
    const originalSelections = selections.map((selection) => Object.assign({}, selection));
    for (const [name, file] of [
      ["manual", manualFile],
      ["manual-directory", manualDirectoryFile],
    ]) {
      expect(snapshot.resolvedSkills?.some((skill) => skill.name === name)).toBe(false);
      expect(snapshot.discoverySkills?.some((skill) => skill.name === name)).toBe(false);
      expect(snapshot.skills.find((skill) => skill.name === name)?.source?.filePath).toBe(file);
    }
    await fs.writeFile(
      filePath,
      "---\ndescription: Transfer\n---\n# Resources\nRead data.bin and run scripts/check.sh.\n",
    );
    const stale = Object.freeze({
      ...snapshot.resolvedSkills!.find((skill) => skill.name === "source")!,
      readContent: "Stale host cache must not be read",
    });
    snapshot.resolvedSkills = snapshot.resolvedSkills!.map((skill) =>
      skill.name === "source" ? stale : skill,
    );
    snapshot.discoverySkills = snapshot.discoverySkills!.map((skill) =>
      skill.name === "source" ? stale : skill,
    );
    if (mode === "discovery") {
      snapshot.prompt = "";
      snapshot.resolvedSkills = [];
    }
    const carrier = await createCarrier("node");
    let active = true;
    const assertCurrent = () => {
      if (!active) {
        throw new Error("turn claim closed");
      }
    };
    const resources = await transferSkillResources({
      snapshot,
      remoteWorkspaceDir: carrier.workspace,
      assertCurrent,
      tunnel: carrier,
      explicitSelections: selections,
    });
    expect(resources).toBeDefined();
    expect(stale.filePath).toBe(filePath);
    expect(stale.readContent).toBe("Stale host cache must not be read");
    await fs.writeFile(filePath, "Changed host instructions after transfer");
    try {
      await withSessionSkillResources(resources!, async () => {
        const { sandbox, catalogOptions, getCatalog } = resourceCatalog(
          resources!,
          carrier.workspace,
        );
        const prepared = await preparePluginHarnessSkills({
          attempt: { skillsSnapshot: snapshot },
          effectiveWorkspace: carrier.workspace,
          sandbox,
          sessionAgentId: "main",
          assertCurrent,
        });
        const legacyMount = resources!.mounts.find((mount) => mount.hostPath === legacyDirectory);
        expect(legacyMount).toBeDefined();
        const legacyTarget = path.posix.join(legacyMount!.containerPath, "SKILL.md");
        const legacyPrompt = remapSkillReferencePaths(
          `Read "${legacyFile}", "${legacyFile}#usage", and "${legacyCompanion}".`,
          prepared.skillReferencePaths,
        );
        const legacyLocations = [...legacyPrompt.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
        expect(legacyLocations).toEqual([
          legacyTarget,
          `${legacyTarget}#usage`,
          path.posix.join(legacyMount!.containerPath, "reference.txt"),
        ]);
        expect(
          remapSkillReferencePaths(`[usage](${legacyFile}#usage)`, prepared.skillReferencePaths),
        ).toBe(`[usage](${legacyTarget}#usage)`);
        expect(await fs.readFile(legacyLocations[0]!, "utf8")).toBe(legacyInstructions);
        expect(await fs.readFile(legacyLocations[1]!.slice(0, -"#usage".length), "utf8")).toBe(
          legacyInstructions,
        );
        expect(await fs.readFile(legacyLocations[2]!, "utf8")).toBe("Legacy companion");
        await expectMissing(path.join(legacyMount!.containerPath, "skills.md"));
        expect(await fs.readFile(legacyFile, "utf8")).toBe(legacyInstructions);
        const sourceScript = path.join(path.dirname(filePath), "scripts/check.sh");
        const references = [
          reviewerFile,
          manualFile,
          manualDirectoryFile,
          sourceScript,
          canonicalManualFile,
          canonicalDirectoryFile,
          path.join(path.dirname(canonicalDirectoryFile), "guide.txt"),
        ];
        const rewritten = remapSkillReferencePaths(
          `Read ${references.map((file) => `"${file}"`).join(", ")}. Keep "${reviewerFile}.bak".`,
          prepared.skillReferencePaths,
        );
        const locations = [...rewritten.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
        expect(locations).toHaveLength(8);
        expect(locations[4]).toBe(locations[1]);
        expect(locations[5]).toBe(locations[2]);
        expect(locations[6]).toBe(path.join(path.dirname(locations[2]!), "guide.txt"));
        for (const [index, content] of [
          reviewer,
          manual,
          manualDirectoryContent,
          "#!/bin/sh\nprintf ready\n",
        ].entries()) {
          expect(await fs.readFile(locations[index]!, "utf8")).toBe(content);
        }
        expect(await fs.readFile(locations[6]!, "utf8")).toBe("Manual directory companion");
        expect(locations[7]).toBe(reviewerFile + ".bak");
        for (const [index, selection] of selections.entries()) {
          const target = remapExplicitSkillSelectionPath(selection, prepared.skillReferencePaths);
          expect(target).toBe(locations[index]);
          expect(path.basename(target)).toBe("SKILL.md");
          expect(await fs.readFile(target, "utf8")).toBe(
            [reviewer, manual, manualDirectoryContent][index],
          );
          expect((await fs.readdir(path.dirname(target))).toSorted()).toEqual(
            index === 2 ? ["SKILL.md", "guide.txt"] : ["SKILL.md"],
          );
        }
        expect(selections).toEqual(originalSelections);
        expect(
          bindHostSkillCatalog({
            ...catalogOptions,
            sandbox: { ...sandbox, readOnlyResourceMounts: [...resources!.mounts] },
          })(),
        ).toEqual([]);
        const inputs = resolveSandboxSkillRuntimeInputs({
          sandbox,
          skillsAnchorWorkspace: sandbox.workspaceDir,
          skillsSnapshot: snapshot,
        });
        expect(inputs.skillsSnapshot).toBeDefined();
        expect(inputs.skillsSnapshot!.prompt.includes(filePath)).toBe(false);
        const promptSkills = resolveCodeModeSkills({
          skillsPrompt: inputs.skillsSnapshot!.prompt,
          candidates: inputs.skillsSnapshot!.resolvedSkills ?? [],
        });
        if (mode === "prompt") {
          expect(
            await readCodeModeSkill(promptSkills.find((skill) => skill.name === "source")!),
          ).toBe(
            "---\ndescription: Transfer\n---\n# Resources\nRead data.bin and run scripts/check.sh.\n",
          );
        } else {
          expect(promptSkills).toEqual([]);
        }
        const catalog = getCatalog();
        expect(catalog.map((skill) => skill.name).toSorted()).toEqual([
          "legacy-reviewer",
          "manual",
          "manual-directory",
          "reviewer",
          "source",
        ]);
        const sourceCatalog = catalog.find((skill) => skill.name === "source")!;
        expect(sourceCatalog.location).toBe(
          path.join(path.dirname(path.dirname(locations[3]!)), "SKILL.md"),
        );
        expect(sourceCatalog.location).not.toBe(filePath);
        expect(sourceCatalog.promptListed).toBe(mode === "prompt");
        const tools = createInstalledSkillTools(catalog);
        finalizeAgentToolAvailability(tools);
        expect((await tools[0]!.execute("search", { query: "data.bin" })).details).toMatchObject({
          skills: [{ name: "source" }],
        });
        expect((await tools[1]!.execute("read", { name: "source" })).details).toMatchObject({
          content:
            "---\ndescription: Transfer\n---\n# Resources\nRead data.bin and run scripts/check.sh.\n",
        });
        active = false;
        expect(getCatalog).toThrow("turn claim closed");
        await expect(tools[0]!.execute("closed-search", { query: "data.bin" })).rejects.toThrow(
          "turn claim closed",
        );
        await expect(tools[1]!.execute("closed", { name: "source" })).rejects.toThrow(
          "turn claim closed",
        );
      });
    } finally {
      active = true;
      await resources?.cleanup();
    }
  },
);

it("keeps node-hosted discovery instructions when they are omitted from the prompt", async () => {
  const { snapshot } = await createSource(16);
  const native = {
    ...snapshot.discoverySkills![0]!,
    name: "node-guide",
    filePath: "node://node-1/skills/node-guide/SKILL.md",
    baseDir: "node://node-1/skills/node-guide",
    readContent: "Native-only instructions remain available.",
  };
  snapshot.discoverySkills!.push(native);
  snapshot.skills.push({ name: native.name, skillKey: native.name });
  const carrier = await createCarrier("node");
  await withResources(await transfer(carrier, snapshot), async (resources) => {
    await withSessionSkillResources(resources, async () => {
      const catalog = resourceCatalog(resources, carrier.workspace).getCatalog();
      const tools = createInstalledSkillTools(catalog);
      finalizeAgentToolAvailability(tools);
      expect(
        (await tools[0]!.execute("search-native", { query: "Native-only" })).details,
      ).toMatchObject({ skills: [{ name: "node-guide" }] });
      expect(
        (await tools[1]!.execute("read-native", { name: "node-guide" })).details,
      ).toMatchObject({ location: native.filePath, content: native.readContent });
      expect(resources.snapshot.prompt).not.toContain("node-guide");
    });
  });
});

it("transfers host bytes rather than stale Gateway bytes", async () => {
  const source = await createSource(16);
  const agentsDir = path.join(source.workspace, "agents");
  const agentFile = path.join(agentsDir, "reviewer.md");
  const gatewayInstructions =
    "---\nname: gateway-reviewer\ndescription: Gateway review\n---\nGateway instructions.\n";
  const hostInstructions =
    "---\nname: host-reviewer\ndescription: Host review\n---\nHost instructions.\n";
  await writeFile(agentsDir, "reviewer.md", gatewayInstructions);
  const hostRoot = temps.make("skill-resource-host-");
  await fs.cp(source.workspace, hostRoot, { recursive: true });
  const script = "#!/bin/sh\nprintf host-script\n";
  await fs.writeFile(path.join(hostRoot, "skills/source/scripts/check.sh"), script);
  const hostPath = (file: string) => path.join(hostRoot, path.relative(source.workspace, file));
  await fs.writeFile(hostPath(agentFile), hostInstructions);
  const gatewayEntries = loadSkillRootRecords({
    dir: agentFile,
    source: "openclaw-extra",
    markdown: true,
  });
  const hostEntries = loadSkillRootRecords({
    dir: hostPath(agentFile),
    source: "openclaw-extra",
    markdown: true,
  });
  const manualFile = path.join(source.workspace, "skills/manual-review/SKILL.md");
  const manualInstructions =
    "---\nname: manual-review\ndescription: Manual review\ndisable-model-invocation: true\n---\nHost manual instructions.\n";
  await writeFile(
    path.dirname(manualFile),
    "SKILL.md",
    manualInstructions.replace("Host", "Gateway"),
  );
  await writeFile(path.dirname(hostPath(manualFile)), "SKILL.md", manualInstructions);
  await writeFile(path.dirname(hostPath(manualFile)), "reference.txt", "Host manual companion");
  const manualSource = loadWorkspaceSkills(hostRoot, { workspaceOnly: true }).find(
    (entry) => entry.skill.name === "manual-review",
  )!;
  const manualEntry = {
    ...manualSource,
    skill: recordSkillFileHost(
      { ...manualSource.skill, filePath: manualFile, baseDir: path.dirname(manualFile) },
      "workspace",
    ),
  };
  const snapshot = await buildSkillSnapshot(source.workspace, {
    entries: [
      ...loadWorkspaceSkills(source.workspace, { workspaceOnly: true }).filter(
        (entry) => entry.skill.name !== "manual-review",
      ),
      manualEntry,
      ...gatewayEntries.map((entry) =>
        Object.assign({}, entry, {
          skill: recordSkillFileHost(Object.assign({}, entry.skill), "gateway"),
        }),
      ),
      ...hostEntries.map((entry) =>
        Object.assign({}, entry, {
          skill: recordSkillFileHost(
            Object.assign({}, entry.skill, { filePath: agentFile, baseDir: agentsDir }),
            "workspace",
          ),
        }),
      ),
    ],
  });
  const workspaceSkill = snapshot.resolvedSkills!.find((skill) => skill.name === "host-reviewer")!;
  const manualCatalog = snapshot.skills.find((skill) => skill.name === "manual-review")!;
  delete manualCatalog.source;
  delete manualCatalog.gatewayFilePath;
  expect(snapshot.resolvedSkills?.some((skill) => skill.name === "manual-review")).toBe(false);
  expect(snapshot.discoverySkills?.some((skill) => skill.name === "manual-review")).toBe(false);
  const manualCommands = buildWorkspaceSkillCommandSpecs(source.workspace, {
    entries: [manualEntry],
  });
  const manualSelections = skillCommandsToExplicitSelections(manualCommands);
  expect(manualSelections).toEqual([{ name: "manual_review", path: manualFile }]);
  const manualReference = expandExplicitSkillReferences({
    text: "$manual_review",
    skillCommands: manualCommands,
  }).body;
  expect(manualReference).toContain("workspace-skill://workspace/manual-review/SKILL.md");
  const selections = [
    recordExplicitSkillSelectionFileHost({ name: "gateway-reviewer", path: agentFile }, "gateway"),
    recordExplicitSkillSelectionFileHost({ name: "host-reviewer", path: agentFile }, "workspace"),
    ...manualSelections,
  ];
  const beforeSelections = structuredClone(selections);
  const beforeSnapshot = structuredClone(snapshot);
  const unexpected = async () => {
    throw new Error("Unexpected document bridge access");
  };
  const release = registerAgentWorkspaceAccess(source.workspace, {
    bridge: { readFile: unexpected, writeFile: unexpected, stat: unexpected },
    loadSkills: async (request) =>
      readWorkspaceSkillSources({
        ...request,
        sourcePlan: resolveWorkspaceSkillSourcePlan(hostRoot, { workspaceOnly: true }),
      }),
    skillResources: {
      readInstructions: (filePath, options) =>
        fs.readFile(hostPath(filePath), { ...options, encoding: "utf8" }),
      resolveExplicitSkill: async (selection) => {
        const loaded = await resolveExplicitSkillResource({
          ...selection,
          path: hostPath(selection.path),
        });
        return loaded
          ? { ...loaded, filePath: selection.path, baseDir: path.dirname(selection.path) }
          : null;
      },
      readSkillFiles: (skill, options) =>
        readSkillResourceFiles({ ...skill, baseDir: hostPath(skill.baseDir) }, options),
    },
  });
  const carrier = await createCarrier("node");
  try {
    await withResources(
      await transfer(carrier, snapshot, {
        workspaceDir: source.workspace,
        explicitSelections: selections,
      }),
      async (resources) => {
        const sourceMount = resources.mounts.find(
          (mount) => mount.hostPath === path.dirname(source.filePath),
        );
        expect(sourceMount).toBeDefined();
        expect(await readText(sourceMount!.containerPath, "scripts/check.sh")).toBe(script);
        await withSessionSkillResources(resources, async () => {
          const { sandbox } = resourceCatalog(resources, carrier.workspace);
          const prepared = await preparePluginHarnessSkills({
            attempt: { skillsSnapshot: snapshot },
            effectiveWorkspace: carrier.workspace,
            sandbox,
            sessionAgentId: "main",
          });
          const prompt = remapSkillReferencePaths(
            `Read "${agentFile}" and "${resolveSkillReadPath(workspaceSkill)}". Keep "${agentFile}.bak".`,
            prepared.skillReferencePaths,
          );
          const locations = [...prompt.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
          expect(locations[0]).not.toBe(locations[1]);
          expect(locations[2]).toBe(agentFile + ".bak");
          const manualTarget = remapExplicitSkillSelectionPath(
            manualSelections[0]!,
            prepared.skillReferencePaths,
          );
          expect(manualTarget).not.toBe(manualFile);
          const remappedManual = remapSkillReferencePaths(
            manualReference,
            prepared.skillReferencePaths,
          );
          expect(remappedManual).toContain(`SKILL.md: ${manualTarget}`);
          expect(remappedManual).not.toContain(
            "workspace-skill://workspace/manual-review/SKILL.md",
          );
          expect(await fs.readFile(manualTarget, "utf8")).toBe(manualInstructions);
          expect(await readText(path.dirname(manualTarget), "reference.txt")).toBe(
            "Host manual companion",
          );
          for (const [index, selection] of selections.slice(0, 2).entries()) {
            const target = remapExplicitSkillSelectionPath(selection, prepared.skillReferencePaths);
            expect(target).toBe(locations[index]);
            expect(await fs.readFile(target, "utf8")).toBe(
              index === 0 ? gatewayInstructions : hostInstructions,
            );
          }
          expect(selections).toEqual(beforeSelections);
          expect(snapshot).toEqual(beforeSnapshot);
          expect(prepared.skillsSnapshot?.prompt).not.toContain(
            resolveSkillReadPath(workspaceSkill),
          );
          expect(
            prepared.skillsSnapshot?.resolvedSkills?.find((skill) => skill.name === "host-reviewer")
              ?.filePath,
          ).toBe(locations[1]);
        });
      },
    );
  } finally {
    release();
  }
});

it("batches small SSH resources within the input budget", async () => {
  const { snapshot, filePath, binary, carrier } = await fixture();
  const base = path.dirname(filePath);
  const files = new Map<string, string>([["empty.txt", ""]]);
  for (let index = 0; index < 20; index += 1) {
    files.set(`nested/${index}/résumé.txt`, `resource ${index}\n`);
  }
  for (const [name, content] of files) {
    await writeFile(base, name, content);
  }
  const resources = await transfer(carrier, snapshot, {
    before: (command) => {
      expect(Buffer.byteLength(command.input!)).toBeLessThanOrEqual(INPUT_LIMIT);
      return command;
    },
  });
  await withResources(resources, async (_resources, remote) => {
    expect(await readBinary(remote)).toEqual(binary);
    for (const [name, content] of files) {
      expect(await readText(remote, name)).toBe(content);
    }
    expect(carrier.writes).toBeLessThanOrEqual(3);
  });
});

it("rejects a valid-shaped init reply advertising a different allocation", async () => {
  const { snapshot } = await createSource();
  const carrier = trackAllocation(await createNodeCarrier(temps.make("skill-resource-node-")));
  const outside = await fs.realpath(temps.make("skill-resource-wrong-mount-"));
  const id = randomUUID().replaceAll("-", "");
  const request: Interception = {
    after: (result, op) =>
      op === "init"
        ? {
            ...result,
            stdout: JSON.stringify({ id, identity: result.stdout, root: outside }),
          }
        : result,
  };
  await expect(transfer(carrier, snapshot, request)).rejects.toThrow("Invalid skill resource");
  expect(carrier.writes).toBe(0);
  expect(await fs.readdir(outside)).toEqual([]);
});

it.each(["malformed", "retired"])(
  "reclaims uncertain init on the next turn or generation retirement (%s)",
  async (failure) => {
    const { snapshot } = await createSource();
    const carrier = trackAllocation(await createNodeCarrier(temps.make("skill-resource-node-")));
    const claim = placementClaim();
    const request: Partial<TransferOptions> & Interception = {
      assertCurrent: claim.assertCurrent,
      after: (result, op) => {
        if (op === "init" && failure === "retired") {
          claim.retire();
        }
        return op === "init" && failure === "malformed" ? { ...result, stdout: "invalid" } : result;
      },
    };
    await expect(transfer(carrier, snapshot, request)).rejects.toThrow();
    expect(carrier.writes).toBe(0);
    expect(carrier.allocated).toBeDefined();
    const restarted = new NodeWorkerWorkspaceRuntime({ root: carrier.home });
    const retention = {
      version: 1 as const,
      gatewayNamespace: carrier.binding.gatewayNamespace,
      controllerId: "restarted-gateway",
      sequence: 1,
      retain: [{ ...carrier.binding, manifestRefs: null }],
    };
    await restarted.applyRetainSnapshot(retention, async () => []);
    expect((await fs.stat(carrier.allocated!)).isDirectory()).toBe(true);
    if (failure === "retired") {
      await restarted.applyRetainSnapshot(
        { ...retention, sequence: 2, retain: [] },
        async () => [],
      );
      await expectMissing(carrier.allocated!);
    } else {
      const previousAllocation = carrier.allocated!;
      await withResources(await transfer(carrier, snapshot), async () => {
        await expectMissing(previousAllocation);
        expect((await fs.stat(carrier.workspace)).isDirectory()).toBe(true);
      });
    }
  },
);

it("recovers lost cleanup without deleting attachments, project files, or linked markers", async () => {
  const { snapshot, binary, carrier } = await fixture();
  let disconnected = false;
  const resources = await transfer(carrier, snapshot, {
    before: (command) => {
      if (disconnected) {
        throw new Error("connection lost");
      }
      return command;
    },
  });
  const remote = resources!.mounts[0]!.containerPath;
  disconnected = true;
  await expect(resources!.cleanup()).rejects.toThrow("connection lost");
  const candidate = (id: string = randomUUID()) =>
    path.join(carrier.workspace, WORKER_ATTACHMENT_DIRECTORY_PREFIX + id);
  const preserved = [
    candidate(),
    path.join(carrier.workspace, "project-inputs"),
    candidate(),
    candidate("project-inputs"),
  ];
  for (const directory of preserved) {
    await writeFile(directory, "keep.txt", "keep");
  }
  await fs.writeFile(path.join(preserved[1]!, ".gitignore"), "*\n");
  await fs.writeFile(path.join(preserved[2]!, ".gitignore"), "*\n# project-owned\n");
  await fs.writeFile(path.join(preserved[3]!, ".gitignore"), "*\n");
  const outside = await fs.realpath(temps.make("skill-resource-preserved-"));
  const externalMarker = path.join(outside, ".gitignore");
  await fs.writeFile(externalMarker, "*\n");
  await fs.writeFile(path.join(outside, "keep.txt"), "keep");
  const linkedRoot = candidate();
  await fs.symlink(outside, linkedRoot, directoryLink);
  preserved.push(linkedRoot);
  for (const link of process.platform === "win32" ? ["hard"] : ["hard", "symbolic"]) {
    const directory = candidate();
    await writeFile(directory, "keep.txt", "keep");
    const marker = path.join(directory, ".gitignore");
    await (link === "hard"
      ? fs.link(externalMarker, marker)
      : fs.symlink(externalMarker, marker, "file"));
    preserved.push(directory);
  }
  const retired = placementClaim();
  retired.retire();
  await expect(
    transfer(carrier, undefined, { assertCurrent: retired.assertCurrent }),
  ).rejects.toThrow("placement retired");
  expect(await readBinary(remote)).toEqual(binary);
  await transfer(carrier);
  await expectMissing(path.dirname(remote));
  for (const directory of preserved) {
    expect(await readText(directory, "keep.txt")).toBe("keep");
  }
  expect((await fs.lstat(linkedRoot)).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(externalMarker, "utf8")).toBe("*\n");
});

it("preserves a replacement turn's resources when an old SSH command arrives late", async () => {
  const { snapshot, binary, carrier } = await fixture();
  const dispatched = createDeferred();
  const executeReceiver = createDeferred();
  const claim = placementClaim();
  let firstCommand = true;
  const oldAttempt = transfer(carrier, undefined, {
    assertCurrent: claim.assertCurrent,
    before: async (command) => {
      command.assertCurrent?.();
      if (firstCommand) {
        firstCommand = false;
        dispatched.resolve();
        await executeReceiver.promise;
      }
      const { assertCurrent: _assertCurrent, ...received } = command;
      return received;
    },
  });
  const oldSettled = oldAttempt.catch(() => {});
  try {
    await dispatched.promise;
    claim.retire();
    const replacement = await transfer(carrier, snapshot);
    const remote = replacement!.mounts[0]!.containerPath;
    expect(await readBinary(remote)).toEqual(binary);
    executeReceiver.resolve();
    await expect(oldAttempt).rejects.toThrow("placement retired");
    expect(await readBinary(remote)).toEqual(binary);
    await replacement!.cleanup();
  } finally {
    executeReceiver.resolve();
    await oldSettled;
  }
});

it("keeps node resources private across a project path collision and partial cleanup", async () => {
  const { snapshot, binary } = await createSource();
  const carrier = trackAllocation(await createNodeCarrier(temps.make("skill-resource-node-")));
  const outside = await fs.realpath(temps.make("skill-resource-project-link-"));
  await fs.writeFile(path.join(outside, "SKILL.md"), "project marker");
  await fs.symlink(outside, path.join(carrier.workspace, "0"), directoryLink);
  const git = (argv: string[]) =>
    carrier.runWorkspaceCommand({ argv: ["git", ...argv], transportRetry: "never" });
  expect((await git(["init"])).code).toBe(0);
  await fs.writeFile(path.join(carrier.workspace, "project.txt"), "project");
  expect((await git(["add", "--all"])).code).toBe(0);
  const trackedBefore = await git(["ls-files"]);
  expect(trackedBefore.code).toBe(0);
  const before = await git(["status", "--porcelain", "--untracked-files=all"]);
  expect(before.code).toBe(0);
  const expectProjectUnchanged = async () => {
    const after = await git(["status", "--porcelain", "--untracked-files=all"]);
    const added = await git(["add", "--all"]);
    const tracked = await git(["ls-files"]);
    expect.soft(after).toMatchObject({ code: 0, stdout: before.stdout });
    expect(added.code).toBe(0);
    expect.soft(tracked).toMatchObject({ code: 0, stdout: trackedBefore.stdout });
  };
  let failCleanup = true;
  const requestSizes: number[] = [];
  const resources = await transfer(carrier, snapshot, {
    before: (command, op) => {
      requestSizes.push(Buffer.byteLength(command.input!));
      let dispatched = command;
      if (op === "cleanup" && failCleanup) {
        failCleanup = false;
        const partialCleanup = `{
                const fs = require('node:fs'), remove = fs.rmSync;
                fs.rmSync = (entry, options) => {
                  if (entry === '0') {
                    remove('0/data.bin');
                    throw Error('resource still open');
                  }
                  return remove(entry, options);
                };
              }`;
        dispatched = prependScript(command, partialCleanup);
      }
      return dispatched;
    },
  });
  const remote = resources!.mounts[0]!.containerPath;
  expect(remote.startsWith(carrier.workspace)).toBe(true);
  expect(await readBinary(remote)).toEqual(binary);
  expect(await readText(outside, "SKILL.md")).toBe("project marker");
  const manifest = await captureWorkspaceManifest({ root: carrier.workspace, baseCommit: null });
  expect(manifest.manifest.entries.map((entry) => entry.path)).toEqual(["project.txt"]);
  await expectProjectUnchanged();
  const largestRequest = Math.max(...requestSizes);
  expect(largestRequest).toBeLessThanOrEqual(INPUT_LIMIT);
  expect(INPUT_LIMIT - largestRequest).toBeLessThan(4);
  await expect(resources!.cleanup()).rejects.toThrow("Skill resource cleanup failed");
  await expectMissing(path.join(remote, "data.bin"));
  expect(await readText(remote, "scripts/check.sh")).toBe("#!/bin/sh\nprintf ready\n");
  await expectProjectUnchanged();
  await resources!.cleanup();
  await expectMissing(carrier.allocated!);
});

it("rejects remote directory identities that collide when rounded to numbers", async () => {
  const { snapshot, carrier } = await fixture();
  await expect(
    transfer(carrier, snapshot, {
      before: (command, op) => {
        const initializing = op === "init";
        const identityShim = `{
                const fs = require('node:fs');
                for (const method of ['lstatSync', 'statSync']) {
                  const original = fs[method];
                  fs[method] = (...args) => {
                    const stat = original(...args);
                    const ino = 9007199254740992n + ${initializing ? 0 : 1}n;
                    stat.ino = typeof stat.ino === 'bigint' ? ino : Number(ino);
                    return stat;
                  };
                }
              }`;
        return prependScript(command, identityShim);
      },
    }),
  ).rejects.toThrow("Skill resource transfer failed");
  expect(carrier.allocated).toBeDefined();
  await expect(fs.readdir(carrier.allocated!)).resolves.toEqual([".gitignore"]);
});

it.each(["cancelled", "retired"])(
  "keeps private node resources until owner cleanup (%s)",
  async (outcome) => {
    const { workspace, filePath, binary, snapshot, carrier: transport } = await fixture("node");
    const controller = new AbortController();
    const claim = placementClaim();
    const resources = await transfer(transport, snapshot, {
      signal: controller.signal,
      assertCurrent: claim.assertCurrent,
    });
    expect(resources).toBeDefined();
    const remote = resources!.mounts[0]!.containerPath;
    expect(remote.startsWith(workspace)).toBe(false);
    expect(await fs.readFile(path.join(remote, "SKILL.md"))).toEqual(await fs.readFile(filePath));
    expect(resources!.snapshot.resolvedSkills![0]!.name).toBe("source");
    expect(await readBinary(remote)).toEqual(binary);
    const windows = process.platform === "win32";
    const modes = [
      ["scripts/check.sh", 0o500],
      ["data.bin", 0o400],
    ] as const;
    for (const [file, mode] of modes) {
      expect((await fs.stat(path.join(remote, file))).mode & (windows ? 0o222 : 0o777)).toBe(
        windows ? 0 : mode,
      );
    }
    const selected = resources!.snapshot.resolvedSkills![0]!;
    const instructions = await fs.readFile(filePath, "utf8");
    expect(selected).toMatchObject({ filePath: `${remote}/SKILL.md`, baseDir: remote });
    expect(selected.sourceInfo).toEqual(snapshot.resolvedSkills![0]!.sourceInfo);
    expect(selected).not.toHaveProperty("resourceRootIdentity");
    expect(snapshot.resolvedSkills![0]!.filePath).toBe(filePath);
    for (const prompt of [
      resources!.snapshot.prompt,
      formatSkillsCompactForPrompt([selected], { descriptionMaxChars: 0 }),
    ]) {
      expect(prompt).toContain(`<location>${remote}/SKILL.md</location>`);
      expect(prompt).not.toContain(filePath);
    }
    await fs.writeFile(filePath, "Instructions changed after transfer");
    const [codeModeSkill] = resolveCodeModeSkills({
      skillsPrompt: resources!.snapshot.prompt,
      candidates: [selected],
    });
    codeModeSkill!.reader = async () => {
      throw new Error("Paired nodes have no Gateway filesystem bridge");
    };
    expect(await readCodeModeSkill(codeModeSkill!)).toBe(instructions);
    expect(await fs.readFile(selected.filePath, "utf8")).toBe(instructions);
    if (outcome === "cancelled") {
      controller.abort();
    } else if (outcome === "retired") {
      claim.retire();
    }
    if (outcome === "retired") {
      await expect(resources!.cleanup()).rejects.toThrow("placement retired");
      expect(await readBinary(remote)).toEqual(binary);
    } else {
      await expect(resources!.cleanup()).resolves.toBeUndefined();
      await expectMissing(remote);
    }
  },
);

it.each([
  { name: "empty batch", patch: { files: [] } },
  { name: "invalid batch member", patch: { files: [null] } },
  { name: "forged directory", patch: { directory: "../outside" } },
  {
    name: "unallocated directory",
    patch: { directory: WORKER_ATTACHMENT_DIRECTORY_PREFIX + randomUUID() },
  },
  { name: "wrong inode", patch: { identity: "0:0" } },
  { name: "absolute root input", patch: { root: "/tmp" } },
  { name: "digest mismatch", target: "file", patch: { hash: "0".repeat(64) } },
  { name: "Windows alternate data stream", target: "file", patch: { name: "0/data.bin:stream" } },
  { name: "Windows trailing-space parent", target: "file", patch: { name: "0/.. /marker" } },
  { name: "Windows reserved device", target: "file", patch: { name: "0/NUL" } },
  { name: "Windows console input", target: "file", patch: { name: "0/CONIN$" } },
  { name: "Windows superscript COM device", target: "file", patch: { name: "0/COM¹.txt" } },
])("rejects $name and cleans only the allocated resources", async ({ patch, target }) => {
  await expectRejectedResourceRequest("node", (input) => {
    const request = JSON.parse(input);
    if (target === "file") {
      request.files[0] = { ...request.files[0], ...patch };
    } else {
      Object.assign(request, patch);
    }
    return JSON.stringify(request);
  });
});

it("rejects resource-relative traversal without writing outside its owned directory", async () => {
  const outside = await fs.realpath(temps.make("skill-resource-escape-"));
  await expectRejectedResourceRequest("node", (input) => {
    const request = JSON.parse(input);
    request.files[0].name = `../${path.basename(outside)}/marker`;
    return JSON.stringify(request);
  });
  expect(await fs.readdir(outside)).toEqual([]);
});

it.each(["ssh", "node"])("rejects an oversized typed resource request over %s", async (carrier) => {
  await expectRejectedResourceRequest(
    carrier,
    (input) => input + " ".repeat(INPUT_LIMIT + 1 - Buffer.byteLength(input)),
    carrier === "node"
      ? "workspace command input exceeds its bound"
      : "Skill resource transfer failed",
  );
});

it.runIf(process.platform !== "win32").each([false, true])(
  "filters stale local skills, retaining same-named node skills: %s",
  async (sameNamedNode) => {
    const snapshot = await createStaleSource(sameNamedNode);
    const carrier = await createCarrier();
    await withResources(await transfer(carrier, snapshot), async (resources) => {
      const names = sameNamedNode ? ["source", "stale"] : ["source"];
      expect(resources.snapshot.skills.map((skill) => skill.name)).toEqual(names);
      expect(resources.snapshot.resolvedSkills?.map((skill) => skill.name)).toEqual(names);
      if (sameNamedNode) {
        return;
      }
      expect(resources.mounts).toHaveLength(1);
      expect(resources.snapshot.prompt).not.toContain("stale");
      const entries = { stale: { apiKey: "must-not-apply" } }; // pragma: allowlist secret
      expect(
        resolveSkillEnvFromSnapshot({
          snapshot: resources.snapshot,
          config: { skills: { entries } },
        }),
      ).toEqual({});
    });
  },
);

it.each(
  ["init", "write"].flatMap((phase) =>
    ["abort", "authority"].map((revocation) => ({ phase, revocation })),
  ),
)("cleans accepted SSH resources after $revocation with $phase", async ({ phase, revocation }) => {
  const { snapshot, carrier: transport } = await fixture();
  const controller = new AbortController();
  const claim = placementClaim(new DOMException("run authority closed", "AbortError"));
  await expect(
    transfer(transport, snapshot, {
      signal: controller.signal,
      assertRunCurrent: claim.assertCurrent,
      after: (result, op) => {
        if (op === phase) {
          if (revocation === "abort") {
            controller.abort();
          } else {
            claim.retire();
          }
        }
        return result;
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(transport.allocated).toBeDefined();
  await expectMissing(transport.allocated!);
});

it("sizes batched uploads incrementally for Unicode, empty, metadata-heavy, and exact-limit chunks", async () => {
  const { snapshot, filePath, carrier } = await fixture("ssh", 0);
  const base = path.dirname(filePath);
  const cjkDir = "日".repeat(80);
  const cjkStem = "本".repeat(75);
  const expected = new Map<string, Buffer>();
  for (let index = 0; index < 245; index += 1) {
    expected.set(`metadata/${cjkDir}/${cjkStem}-${index}-🦞.txt`, Buffer.alloc(0));
  }
  const exactLimitPayload = Buffer.alloc(110_000, 0xab);
  expected.set("z-exact-limit.bin", exactLimitPayload);
  expected.set("z-trailing-empty.txt", Buffer.alloc(0));
  expected.set("z-trailing-unicode-日本語.txt", Buffer.from("trailing utf8 🦞\n"));

  for (const [name, content] of expected) {
    await writeFile(base, name, content);
  }

  const writeSizes: number[] = [];
  let writeEnvelopeStringifies = 0;
  const origStringify = JSON.stringify;
  const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
    const out = origStringify.call(
      JSON,
      value,
      replacer as Parameters<typeof JSON.stringify>[1],
      space as Parameters<typeof JSON.stringify>[2],
    );
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value as { op?: unknown }).op === "write" &&
      Array.isArray((value as { files?: unknown }).files) &&
      (value as { files: unknown[] }).files.length > 0
    ) {
      writeEnvelopeStringifies += 1;
    }
    return out;
  });

  let resources: Awaited<ReturnType<typeof transferSkillResources>>;
  try {
    resources = await transfer(carrier, snapshot, {
      before: (command, op) => {
        if (op === "write") {
          writeSizes.push(Buffer.byteLength(command.input!));
        }
        return command;
      },
    });
  } finally {
    stringifySpy.mockRestore();
  }

  await withResources(resources, async (_resources, remote) => {
    for (const [name, content] of expected) {
      expect(await fs.readFile(path.join(remote, name))).toEqual(content);
    }
  });

  expect(carrier.writes).toBeGreaterThanOrEqual(3);
  expect(writeSizes).toHaveLength(carrier.writes);
  const largestRequest = Math.max(...writeSizes);
  expect(largestRequest).toBeLessThanOrEqual(INPUT_LIMIT);
  expect(INPUT_LIMIT - largestRequest).toBeLessThan(4);
  expect(writeEnvelopeStringifies).toBe(carrier.writes);
});
