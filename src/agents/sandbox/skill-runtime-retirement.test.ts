import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { prepareSkillBundle } from "../../skills/library/bundle.js";
import { projectSandboxSkillFiles } from "../../skills/loading/workspace-skill-runtime-generation.js";
import * as processes from "../bash-process-registry.js";
import { createProcessSessionFixture } from "../bash-process-registry.test-helpers.js";
import { withSandboxContainerLifecycle } from "./container-lifecycle.js";
import { retainSandboxContainerUsage } from "./container-usage.js";
import * as persistent from "./persistent-exec.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import * as registry from "./registry.js";
import { removeRegistryEntry, updateRegistry, withSandboxRegistryEntryLock } from "./registry.js";
import { useSandboxRegistryState } from "./registry.test-support.js";
import { retireUnusedSandboxSkillGenerations } from "./skill-runtime-retirement.js";

const state = useSandboxRegistryState("sandbox-skill-retirement-");

it.for(
  (
    [
      "background",
      "persistent",
      "lease",
      "SSH lease",
      "SSH background",
      "SSH target",
      "mirror background",
      "mirror lease",
      "mirror target",
      "mirror peer",
      "plugin lease",
      "plugin background",
      "plugin target",
      "registry",
      "lifecycle",
      "custody read",
      "initial read",
      "refresh",
    ] as const
  ).flatMap((kind) => [false, true].map((legacy) => ({ kind, legacy }))),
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
    const mirror = kind.startsWith("mirror");
    const remote = mirror || kind.startsWith("plugin") || kind.startsWith("SSH");
    const materialized = remote && !mirror;
    const backendId = mirror
      ? "mirror"
      : kind.startsWith("plugin")
        ? "plugin"
        : remote
          ? "ssh"
          : "docker";
    const entry = {
      containerName: "fixture",
      backendId,
      sessionKey: "scope",
      ...(materialized ? {} : { workspaceDir }),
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
    const competing = kind.endsWith("lease")
      ? await acquireSandboxRuntimeUse({ workspaceDir, scopeKey: "scope" })
      : undefined;
    using lifetime = new DisposableStack();
    const setupUse = lifetime.adopt(retainSandboxContainerUsage("scope"), (release) => release());
    const release = kind === "background" ? retainSandboxContainerUsage("scope") : () => {};
    const retire = (options?: {
      signal?: AbortSignal;
      assertCurrent?: () => void;
      target?: string;
    }) =>
      retireUnusedSandboxSkillGenerations({
        setupUse,
        scopeKey: "scope",
        materialized,
        managedRemote: remote
          ? {
              id: backendId,
              runtimeId: entry.containerName,
              configLabel: options?.target ?? entry.image,
            }
          : undefined,
        signal: options?.signal,
        qualified: [generation("current")],
        workspaceDir,
        targetWorkspaceDir,
        assertCurrent: options?.assertCurrent ?? (() => {}),
        retire: async (run) => {
          await use.retireUnused(run);
        },
      });
    try {
      if (remote && kind.endsWith("background")) {
        const session = createProcessSessionFixture({ id: "ssh-reader", backgrounded: true });
        session.sandboxContainerName = entry.containerName;
        const list = vi
          .spyOn(processes, "listExecSessionsForCancellation")
          .mockReturnValue([session]);
        await retire();
        session.exited = true;
        session.finalizing = true;
        await retire();
        session.finalizing = false;
        session.cleanupUncertain = true;
        await retire();
        list.mockRestore();
        expect(custody).not.toHaveBeenCalled();
      } else if (kind === "mirror peer") {
        await updateRegistry(peer);
        await retire();
        expect(custody).not.toHaveBeenCalled();
        await removeRegistryEntry(peer.containerName);
      } else if (kind.endsWith("target")) {
        await retire({ target: "other" });
        expect(custody).not.toHaveBeenCalled();
      } else if (kind === "registry" || kind === "lifecycle") {
        await updateRegistry(peer);
        const attempt = () => withinTest(retire(), signal);
        if (kind === "registry") {
          await withSandboxRegistryEntryLock(peer, attempt);
        } else {
          await withSandboxContainerLifecycle(peer.containerName, undefined, attempt);
        }
        expect(custody).not.toHaveBeenCalled();
        await removeRegistryEntry(peer.containerName);
      } else if (kind === "initial read" || kind === "refresh" || kind === "custody read") {
        const manifest = path.join(directory, ".openclaw-sync.json");
        const before = await fs.readFile(manifest, "utf8");
        const original = registry.readRegistry;
        const reads = vi.spyOn(registry, "readRegistry");
        const unavailable = Object.assign(new Error("disk I/O error"), {
          code: "ERR_SQLITE_ERROR",
          errcode: 10,
        });
        const failRead = (error: Error, onRead?: () => void) => {
          const fail = async () => {
            onRead?.();
            throw error;
          };
          if (kind === "custody read") {
            custody.mockImplementationOnce(fail);
            return;
          }
          if (kind === "refresh") {
            reads.mockImplementationOnce(original);
          }
          reads.mockImplementationOnce(fail);
        };
        failRead(unavailable);
        await retire();
        expect(reads).toHaveBeenCalledTimes(kind === "initial read" ? 1 : 2);
        const denied = Object.assign(new Error("lost state owner"), {
          code: "GATEWAY_STATE_OWNER_REQUIRED",
        });
        failRead(denied);
        await expect(retire()).rejects.toBe(denied);
        const controller = new AbortController();
        const reason = new Error("cancelled");
        failRead(unavailable, () => controller.abort(reason));
        await expect(retire({ signal: controller.signal })).rejects.toBe(reason);
        let authorized = true;
        failRead(unavailable, () => {
          authorized = false;
        });
        await expect(
          retire({
            assertCurrent: () => {
              if (!authorized) {
                throw denied;
              }
            },
          }),
        ).rejects.toBe(denied);
        expect(custody).toHaveBeenCalledTimes(kind === "custody read" ? 4 : 0);
        expect(await fs.readFile(manifest, "utf8")).toBe(before);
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
    const manifest = JSON.parse(
      await fs.readFile(path.join(directory, ".openclaw-sync.json"), "utf8"),
    );
    expect(manifest.runtime.generations).toEqual([generation("current")]);
    expect(manifest.runtime.legacyRetirements ?? []).toEqual([]);
  },
);
