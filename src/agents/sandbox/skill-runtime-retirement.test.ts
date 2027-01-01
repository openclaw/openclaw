import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { prepareSkillBundle } from "../../skills/library/bundle.js";
import { retainSandboxContainerUsage } from "./container-usage.js";
import * as persistent from "./persistent-exec.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import { updateRegistry } from "./registry.js";
import { useSandboxRegistryState } from "./registry.test-support.js";
import { retireUnusedSandboxSkillGenerations } from "./skill-runtime-retirement.js";

const state = useSandboxRegistryState("sandbox-skill-retirement-");

it.each(
  (["background", "persistent", "lease"] as const).flatMap((kind) =>
    [false, true].map((legacy) => ({ kind, legacy })),
  ),
)(
  "preserves old copies while $kind execution owns them (legacy=$legacy)",
  async ({ kind, legacy }) => {
    const workspaceDir = path.join(state.root, "workspace");
    const targetWorkspaceDir = path.join(state.root, "skill-workspace");
    const directory = path.join(targetWorkspaceDir, "skills");
    const generation = (destination: string) => ({
      contextKey: "a".repeat(64),
      identity: '["demo","demo"]',
      destination,
      origin: "skills/demo",
      revision: prepareSkillBundle([{ path: "SKILL.md", encoding: "utf8", content: destination }])
        .revision,
      sourceRevision: "c".repeat(64),
      skillName: "demo",
      runtime: { kind: "installed", family: "node", executable: "/usr/bin/node" },
    });
    for (const child of ["old", "current"]) {
      await fs.mkdir(path.join(directory, child), { recursive: true });
      await fs.writeFile(path.join(directory, child, "SKILL.md"), child);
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
    await updateRegistry({
      containerName: "fixture",
      backendId: "docker",
      sessionKey: "scope",
      workspaceDir,
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "fixture",
    });
    using use = await acquireSandboxRuntimeUse({ workspaceDir, scopeKey: "scope" });
    const custody = vi
      .spyOn(persistent, "hasSandboxPersistentExecCustody")
      .mockResolvedValue(kind === "persistent");
    const competing =
      kind === "lease"
        ? await acquireSandboxRuntimeUse({ workspaceDir, scopeKey: "scope" })
        : undefined;
    const release = kind === "background" ? retainSandboxContainerUsage("scope") : () => {};
    const retire = () =>
      retireUnusedSandboxSkillGenerations({
        workspaceDir,
        targetWorkspaceDir,
        assertCurrent: () => {},
        retire: async (run) => {
          await use.retireUnused(run);
        },
      });
    try {
      await retire();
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
    await fs.writeFile(document, "current");
    await retire();
    await expect(fs.access(path.join(directory, "old"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(document, "utf8")).toBe("current");
  },
);
