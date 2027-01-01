import fs from "node:fs";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { prepareEmbeddedSkills } from "../../agents/embedded-agent-runner/skill-runtime.js";
import { resolveRuntimeSkillsPrompt } from "../../agents/embedded-agent-runner/skills-prompt.js";
import * as runtimeAdmission from "../../agents/sandbox/skill-runtime.js";
import { createAgentToolsSandboxContext } from "../../agents/test-helpers/agent-tools-sandbox-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import * as packageRoots from "../../infra/openclaw-root.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { SANDBOX_NODE_ASSETS } from "../../shared/sandbox-node-runtime.js";
import * as stateReads from "../../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { resolveSkillCommandInvocation } from "../discovery/chat-command-invocation.js";
import { prepareSkillCommandsForWorkspace } from "../discovery/chat-commands.js";
import * as librarySelection from "../library/selection.js";
import { saveSkillLibrary } from "../library/service.js";
import { bumpSkillsSnapshotVersion } from "../runtime/refresh-state.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import { collectBundledSandboxSkills, SANDBOX_SKILL_MANIFEST } from "./bundled-sandbox-runtime.js";
import { resolveWorkspaceSkillPromptEntries } from "./workspace-skill-loader.js";
import { buildSkillSnapshot } from "./workspace-skill-prompt.js";
import { syncWorkspaceSkills } from "./workspace-skill-sync.runtime.js";

vi.mock("../../plugins/plugin-registry-contributions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/plugin-registry-contributions.js")>()),
  loadPluginManifestRegistryForPluginRegistry: () => ({ diagnostics: [], plugins: [] }),
}));

const dirs = useStateDatabaseTempDirs();
const content = "---\nname: guide\ndescription: Saved procedure\n---\n# Synthetic guide\n";

async function fixture() {
  const root = dirs.make("workspace-library-read-");
  const workspaceDir = dirs.make("workspace-library-workspace-");
  const config: OpenClawConfig = { plugins: { enabled: false } };
  const options = { env: { OPENCLAW_STATE_DIR: root } };
  const profile = ensureProfileForEmail("reader@example.test", options);
  const authority = {
    profileId: profile.id,
    scopes: ["operator.read", "operator.write"],
    getConfig: () => config,
    assertCurrent() {},
  };
  const save = (body: string, prior?: { skillId: string; revision: string }, slug = "guide") =>
    saveSkillLibrary(
      authority,
      {
        slug,
        content: body,
        expectedRevision: prior?.revision ?? null,
        ...(prior ? { skillId: prior.skillId } : {}),
      },
      options,
    );
  const saved = await save(content);
  const { skillId, revision, name, ownerProfileId } = saved.entry;
  const pin = { skillId, revision, name, ownerProfileId };
  const updated = await save(content.replace("Saved procedure", "Replacement procedure"), pin);
  await closeOpenClawStateDatabaseAsync();
  const loadOptions = {
    config,
    managedSkillsDir: path.join(root, "skills"),
    bundledSkillsDir: path.join(root, "bundled"),
    librarySelections: [pin],
    eligibility: {},
  };
  return {
    root,
    workspaceDir,
    config,
    authority,
    options,
    pin,
    updated,
    rename: () =>
      save(content.replace("Saved procedure", "Replacement procedure"), updated.entry, "new-guide"),
    loadOptions,
    run: <T>(use: () => Promise<T>) =>
      withEnvAsync(
        {
          OPENCLAW_STATE_DIR: root,
          OPENCLAW_BUNDLED_SKILLS_DIR: loadOptions.bundledSkillsDir,
        },
        use,
      ),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

it.each([
  { builder: "runtime", selected: true },
  { builder: "embedded", selected: true },
  { builder: "runtime", selected: false },
  { builder: "embedded", selected: false },
] as const)(
  "preserves library aliases in $builder bound delivery (selected=$selected)",
  async ({ builder, selected }) => {
    const test = await fixture();
    await test.run(async () => {
      const target = dirs.make("library-sandbox-target-");
      const packageRoot = path.join(test.root, "package");
      const packaged = path.join(packageRoot, "skills", "demo");
      fs.mkdirSync(packaged, { recursive: true });
      fs.writeFileSync(
        path.join(packaged, "SKILL.md"),
        '---\nname: demo\ndescription: Packaged helper\nmetadata: {"openclaw":{"sandboxRuntime":"node"}}\n---\nRun node helper.mjs.\n',
      );
      fs.writeFileSync(path.join(packaged, "helper.mjs"), 'console.log("ready");\n');
      fs.mkdirSync(path.join(packageRoot, SANDBOX_NODE_ASSETS), { recursive: true });
      fs.writeFileSync(
        path.join(packageRoot, SANDBOX_NODE_ASSETS, SANDBOX_SKILL_MANIFEST),
        JSON.stringify(await collectBundledSandboxSkills(packageRoot)),
      );
      vi.spyOn(packageRoots, "resolveOpenClawPackageRoot").mockResolvedValue(packageRoot);
      vi.spyOn(runtimeAdmission, "admitSandboxSkillRuntime").mockResolvedValue({
        kind: "installed",
        image: "image",
        container: "container",
        family: "node",
        executable: "/usr/bin/node",
      });
      await writeSkill({
        dir: path.join(test.workspaceDir, "skills", "guide"),
        name: "guide",
        description: "Ordinary local guide",
      });
      test.config.agents = {
        defaults: { skills: ["demo", "guide", ...(selected ? [test.pin.name] : [])] },
      };
      const options = {
        ...test.loadOptions,
        bundledSkillsDir: path.join(packageRoot, "skills"),
        agentId: "main",
      };
      const snapshot = await buildSkillSnapshot(test.workspaceDir, options);
      snapshot.librarySelections = [test.pin];
      expect(snapshot.prompt.includes(test.pin.name)).toBe(selected);
      const onSelection = vi.fn();
      const usage = await syncWorkspaceSkills({
        ...options,
        sourceWorkspaceDir: test.workspaceDir,
        targetWorkspaceDir: target,
        skillsSnapshot: snapshot,
        readOnlyTarget: true,
        sandboxRuntime: {
          usesDefaultImage: true,
          guestSkillsDir: "/workspace/skills",
          contextKey: "a".repeat(64),
          onSelection,
          onPending: () => {
            throw new Error("The prepared library fixture must not be pending.");
          },
        },
      });
      expect(onSelection).toHaveBeenCalled();
      const copied = usage.find((row) => row.skillName === test.pin.name);
      expect(Boolean(copied)).toBe(selected);
      if (copied) {
        expect(fs.readFileSync(copied.readPath, "utf8")).toBe(content);
      }
      const sandbox = {
        ...createAgentToolsSandboxContext({
          workspaceDir: test.workspaceDir,
          skillsWorkspaceDir: target,
        }),
        skillsSelectionBound: true,
        skillUsagePaths: usage,
      };
      const prompt =
        builder === "runtime"
          ? (
              await resolveRuntimeSkillsPrompt({
                sandbox,
                skillsAnchorWorkspace: test.workspaceDir,
                skillsSnapshot: snapshot,
                config: test.config,
                agentId: "main",
              })
            ).prompt
          : (
              await prepareEmbeddedSkills({
                attempt: { config: test.config, skillsSnapshot: snapshot },
                effectiveWorkspace: test.workspaceDir,
                sandbox,
                sessionAgentId: "main",
                includeCodeModeSkills: false,
                resolveSkillEnvironment: false,
              })
            ).skillsPrompt;
      expect(prompt).toContain("Packaged helper");
      expect(prompt).toContain("Ordinary local guide");
      expect(prompt.includes(test.pin.name)).toBe(selected);
      expect(prompt.includes("Saved procedure")).toBe(selected);
      expect(prompt).not.toContain("Replacement procedure");
      expect(prompt).not.toContain(test.pin.skillId + "/" + test.pin.revision);
    });
  },
);

async function prepare(test: Fixture, assertCurrent?: () => void) {
  return (
    await resolveWorkspaceSkillPromptEntries(test.workspaceDir, {
      ...test.loadOptions,
      assertCurrent,
    })
  ).eligible;
}

function holdLibraryRead(afterRead = false) {
  const entered = createDeferredCore();
  const gate = createDeferredCore();
  const original = librarySelection.prepareSkillLibrarySelection;
  vi.spyOn(librarySelection, "prepareSkillLibrarySelection").mockImplementationOnce(
    async (...args) => {
      const entries = afterRead ? await original(...args) : undefined;
      entered.resolve();
      await gate.promise;
      return entries ?? original(...args);
    },
  );
  return async <T>(pending: Promise<T>, change: () => void | Promise<void>) => {
    const settled = pending.catch(() => undefined);
    try {
      expect(
        await Promise.race([entered.promise.then(() => true), settled.then(() => false)]),
        "Library preparation did not yield",
      ).toBe(true);
      await change();
      gate.resolve();
      return await pending;
    } finally {
      gate.resolve();
      await settled;
    }
  };
}

it("prepares cold and warm pinned commands without parent SQL and preserves filtering", async () => {
  const test = await fixture();
  await writeSkill({
    dir: path.join(test.workspaceDir, "skills", "local"),
    name: "local",
    description: "Local procedure",
  });
  requireNodeSqlite();
  const sql = observeMainThreadSql({ includeClose: true });
  try {
    await test.run(async () => {
      const commandParams = {
        workspaceDir: test.workspaceDir,
        cfg: test.config,
        sessionEntry: {
          permissionMode: "full" as const,
          skillLibrarySelections: [test.pin],
        },
      };
      for (let pass = 0; pass < 2; pass++) {
        const commands = await prepareSkillCommandsForWorkspace(commandParams);
        expect(commands.map((command) => command.skillName)).toEqual(["local", test.pin.name]);
        const selected = commands[1]!;
        expect(selected.description).toBe("Saved procedure");
        expect(selected.librarySlug).toBe("guide");
        expect(selected.skillFile).toContain(`${path.sep}${test.pin.revision}${path.sep}`);
        expect(fs.readFileSync(selected.skillFile!, "utf8")).toBe(content);
      }
      const filtered = await prepareSkillCommandsForWorkspace({
        ...commandParams,
        skillFilter: [test.pin.name],
      });
      expect(filtered.map((command) => command.skillName)).toEqual([test.pin.name]);
      expect(await prepareSkillCommandsForWorkspace({ ...commandParams, skillFilter: [] })).toEqual(
        [],
      );
      await closeOpenClawStateDatabaseAsync();
    });
    sql.expectIdle();
  } finally {
    sql.restore();
  }
});

it.each(["seed", "session"] as const)(
  "carries %s revision metadata into fresh command preparation without rereading it",
  async (kind) => {
    const test = await fixture();
    await test.run(async () => {
      if (kind === "session") {
        onTestFinished((await prepareUserProfileCatalog(test.options)).release);
      }
      using reads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
      const pins =
        kind === "seed"
          ? await librarySelection.seedSkillLibrarySelection(test.authority, test.options)
          : (await librarySelection.prepareSkillLibrarySession(test.authority, test.options))
              .selections;
      expect(pins).toEqual([
        {
          skillId: test.updated.entry.skillId,
          revision: test.updated.entry.revision,
          name: test.updated.entry.name,
          ownerProfileId: test.updated.entry.ownerProfileId,
        },
      ]);
      const commands = await prepareSkillCommandsForWorkspace({
        workspaceDir: test.workspaceDir,
        cfg: test.config,
        sessionEntry: { permissionMode: "full", skillLibrarySelections: pins },
      });
      expect(
        commands.map(({ skillName, description, librarySlug }) => ({
          skillName,
          description,
          librarySlug,
        })),
      ).toEqual([
        {
          skillName: test.updated.entry.name,
          description: "Replacement procedure",
          librarySlug: "guide",
        },
      ]);
      expect(fs.readFileSync(commands[0]!.skillFile!, "utf8")).toBe(
        content.replace("Saved procedure", "Replacement procedure"),
      );
      expect(
        reads.mock.calls.filter(([, command]) => command.type === "skillLibrary.read"),
      ).toHaveLength(1);
      expect(
        reads.mock.calls.filter(([, command]) => command.type === "skills.library.descriptions"),
      ).toEqual([]);
    });
  },
);

it("uses the renamed library slug after warming commands for the same session pin", async () => {
  const test = await fixture();
  const commandParams = {
    workspaceDir: test.workspaceDir,
    cfg: test.config,
    sessionEntry: {
      permissionMode: "full" as const,
      skillLibrarySelections: [test.pin],
    },
  };
  await test.run(async () => {
    const resolve = async (slug: string) =>
      resolveSkillCommandInvocation({
        commandBodyNormalized: `/skill ${slug}`,
        skillCommands: await prepareSkillCommandsForWorkspace(commandParams),
      });
    expect((await resolve("guide"))?.command.name).toBe(test.pin.name);

    await test.rename();

    expect((await resolve("new-guide"))?.command.name).toBe(test.pin.name);
    expect(await resolve("guide")).toBeNull();
  });
});

it("refresh retries retain captured Library root and pin values", async () => {
  const test = await fixture();
  const originalPin = { ...test.pin };
  const otherRoot = dirs.make("workspace-library-other-");
  const hold = holdLibraryRead();
  await test.run(async () => {
    const pending = prepare(test);
    await hold(pending, async () => {
      process.env.OPENCLAW_STATE_DIR = otherRoot;
      test.pin.revision = test.updated.entry.revision;
      test.pin.name = "changed-during-preparation";
      test.loadOptions.librarySelections.push({
        ...test.pin,
        name: "added-during-preparation",
      });
      await writeSkill({
        dir: path.join(test.workspaceDir, "skills", "arrived"),
        name: "arrived",
        description: "Arrived during preparation",
      });
      bumpSkillsSnapshotVersion({ workspaceDir: test.workspaceDir, reason: "manual" });
    });
    const entries = await pending;
    expect(entries.map(({ skill }) => skill.name)).toEqual(["arrived", originalPin.name]);
    expect(entries[1]?.skill.description).toBe("Saved procedure");
    expect(entries[1]?.skill.filePath).toBe(
      path.join(
        test.root,
        "skill-library",
        originalPin.skillId,
        "revisions",
        originalPin.revision,
        "SKILL.md",
      ),
    );
    expect(fs.readFileSync(entries[1]!.skill.filePath, "utf8")).toBe(content);
    expect(fs.existsSync(path.join(otherRoot, "state", "openclaw.sqlite"))).toBe(false);
  });
});

it("refuses an invalidated caller after warm Library preparation", async () => {
  const test = await fixture();
  await test.run(async () => {
    await prepare(test);
    const hold = holdLibraryRead(true);
    const closed = new Error("Synthetic Library caller was invalidated");
    let current = true;
    const pending = prepare(test, () => {
      if (!current) {
        throw closed;
      }
    });
    await expect(
      hold(pending, () => {
        current = false;
      }),
    ).rejects.toBe(closed);
  });
});
