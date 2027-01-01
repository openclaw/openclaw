import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { prepareSkillBundle } from "../../skills/library/bundle.js";
import { projectSandboxSkillFiles } from "../../skills/loading/workspace-skill-runtime-generation.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { withSandboxContainerLifecycle } from "./container-lifecycle.js";
import { retainSandboxContainerUsage } from "./container-usage.js";
import * as persistent from "./persistent-exec.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import { removeRegistryEntry, updateRegistry, withSandboxRegistryEntryLock } from "./registry.js";
import { useSandboxRegistryState } from "./registry.test-support.js";
import { retireUnusedSandboxSkillGenerations } from "./skill-runtime-retirement.js";

const state = useSandboxRegistryState("sandbox-skill-retirement-");

async function withPeerDatabaseLock(containerName: string, run: () => Promise<void>) {
  const context = captureOpenClawStateWorkerContext();
  const { admission } = context;
  const input = { containerName, owner: "fixture-peer" };
  const lock = (type: "sandboxRegistry.acquireLock" | "sandboxRegistry.releaseLock") =>
    stateWorker.runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute({ type, input }),
      {
        createAdmission: createSqliteWorkerWriteAdmission(admission.assertCurrent, [
          admission.databasePath,
        ]),
      },
    );
  expect(await lock("sandboxRegistry.acquireLock")).toBe(true);
  let refusals = 0;
  const intercept = sqliteWorkerOwnerProbe.command(stateWorker, async (command, options, scope) => {
    const result = await scope.execute(command, options);
    if (command.type === "sandboxRegistry.acquireLock" && result === false && ++refusals > 1) {
      throw new Error("Retirement retried a busy registry lock");
    }
    return result;
  });
  try {
    await run();
    expect(refusals).toBe(1);
  } finally {
    intercept.mockRestore();
    await lock("sandboxRegistry.releaseLock");
  }
}

it.for(
  (["background", "persistent", "lease", "registry", "lifecycle", "database"] as const).flatMap(
    (kind) => [false, true].map((legacy) => ({ kind, legacy })),
  ),
)(
  "preserves old copies while $kind is busy (legacy=$legacy)",
  async ({ kind, legacy }, { signal }) => {
    const workspaceDir = path.join(state.root, "workspace");
    const targetWorkspaceDir = path.join(state.root, "skill-workspace");
    const directory = path.join(targetWorkspaceDir, "skills");
    const runtime = { kind: "installed", family: "node", executable: "/usr/bin/node" } as const;
    const current = projectSandboxSkillFiles(
      [{ path: "SKILL.md", encoding: "utf8", content: "current" }],
      runtime,
    )[0]!.content;
    const generation = (destination: string) => ({
      contextKey: "a".repeat(64),
      identity: '["demo","demo"]',
      destination,
      origin: "skills/demo",
      revision: prepareSkillBundle([
        {
          path: "SKILL.md",
          encoding: "utf8",
          content: destination === "current" ? current : destination,
        },
      ]).revision,
      sourceRevision: "c".repeat(64),
      skillName: "demo",
      runtime,
    });
    for (const child of ["old", "current"]) {
      await fs.mkdir(path.join(directory, child), { recursive: true });
      await fs.writeFile(
        path.join(directory, child, "SKILL.md"),
        child === "current" ? current : child,
      );
    }
    await fs.writeFile(
      path.join(directory, ".openclaw-sync.json"),
      JSON.stringify({
        destinations: { '["demo","demo"]': "current" },
        sourceVersion: 1,
        skillsVersion: 1,
        skillRootsFingerprint: "fixture",
        runtime: {
          generations: legacy
            ? [generation("current")]
            : [generation("old"), generation("current")],
          ...(legacy
            ? {
                legacyRetirements: [
                  {
                    contextKey: "a".repeat(64),
                    identity: '["demo","demo"]',
                    skillName: "demo",
                    destination: "old",
                    replacement: "current",
                  },
                ],
              }
            : {}),
        },
      }),
    );
    const entry = {
      containerName: "fixture",
      backendId: "docker",
      sessionKey: "scope",
      workspaceDir,
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "fixture",
    };
    await updateRegistry(entry);
    const peer = { ...entry, containerName: "peer", sessionKey: "peer" };
    using use = await acquireSandboxRuntimeUse({ workspaceDir, scopeKey: "scope" });
    const custody = vi
      .spyOn(persistent, "hasSandboxPersistentExecCustody")
      .mockResolvedValue(kind === "persistent");
    const competing =
      kind === "lease"
        ? await acquireSandboxRuntimeUse({ workspaceDir, scopeKey: "scope" })
        : undefined;
    using lifetime = new DisposableStack();
    const setupUse = lifetime.adopt(retainSandboxContainerUsage("scope"), (release) => release());
    const release = kind === "background" ? retainSandboxContainerUsage("scope") : () => {};
    const retire = () =>
      retireUnusedSandboxSkillGenerations({
        setupUse,
        qualified: [generation("current")],
        workspaceDir,
        targetWorkspaceDir,
        assertCurrent: () => {},
        retire: async (run) => {
          await use.retireUnused(run);
        },
      });
    try {
      if (kind === "registry" || kind === "lifecycle" || kind === "database") {
        await updateRegistry(peer);
        const attempt = () => withinTest(retire(), signal);
        if (kind === "registry") {
          await withSandboxRegistryEntryLock(peer, attempt);
        } else if (kind === "lifecycle") {
          await withSandboxContainerLifecycle(peer.containerName, undefined, attempt);
        } else {
          await withPeerDatabaseLock(peer.containerName, attempt);
        }
        expect(custody).not.toHaveBeenCalled();
        await removeRegistryEntry(peer.containerName);
      } else {
        await retire();
      }
      expect(await fs.readFile(path.join(directory, "old", "SKILL.md"), "utf8")).toBe("old");
    } finally {
      release();
      competing?.[Symbol.dispose]();
    }
    custody.mockResolvedValue(false);
    const document = path.join(directory, "current", "SKILL.md");
    await fs.writeFile(document, "damaged");
    await retire();
    expect(await fs.readFile(path.join(directory, "old", "SKILL.md"), "utf8")).toBe("old");
    await fs.writeFile(document, current);
    await retire();
    await expect(fs.access(path.join(directory, "old"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(document, "utf8")).toBe(current);
  },
);
