import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { createCanonicalFixtureSkill } from "../../skills/test-support/test-helpers.js";
import { bindHostSkillCatalog } from "../harness/host-skills.js";
import { readInstalledSkill } from "../installed-skill-catalog.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { resolveSandboxFileMutationQueueKey } from "./file-mutation-identity.js";
import { SandboxFsPathGuard } from "./fs-bridge-path-safety.js";
import {
  createSandbox,
  expectOnlyCanonicalPathCommands,
  createSandboxFsBridge,
  dockerExecResult,
  getDockerArg,
  getDockerScript,
  installFsBridgeTestHarness,
  mockContainerCanonicalPaths,
  mockedExecDockerRaw,
  mockedOpenRootFile,
  withTempDir,
} from "./fs-bridge.test-helpers.js";
import { buildSandboxFsMounts, resolveWritableSandboxBindHostRoots } from "./fs-paths.js";

function mountedSandbox(
  workspaceDir: string,
  docker: Partial<ReturnType<typeof createSandbox>["docker"]> = {},
) {
  return createSandbox({
    workspaceDir,
    agentWorkspaceDir: workspaceDir,
    workspaceAccess: "rw",
    docker: { ...createSandbox().docker, ...docker },
  });
}

describe("sandbox effective filesystem mounts", () => {
  installFsBridgeTestHarness();

  it.runIf(process.platform !== "win32")(
    "compares backing identity for distinct bind roots",
    async () => {
      await withTempDir("directory-backing-", async (root) => {
        const workspace = await fs.realpath(root);
        const source = path.join(workspace, "source");
        await fs.mkdir(path.join(source, "docs"), { recursive: true });
        const mirror = path.join(workspace, "mirror");
        // Supply separate root spellings while keeping real device and inode checks.
        await fs.symlink(source, mirror);
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            { hostRoot: source, containerRoot: "/data", source: "workspace", writable: true },
            {
              hostRoot: mirror,
              canonicalHostRoot: mirror,
              containerRoot: "/mirror",
              source: "bind",
              writable: false,
            },
          ],
          runCommand: async (script, options) => {
            if (!script.includes(" -ef ")) {
              return { stdout: Buffer.from("/data/docs\n") };
            }
            const args = (options?.args ?? []).map((arg) =>
              arg
                .replace(/^\/data(?=\/|$)/u, source)
                .replace(/^\/mirror(?=\/|$)/u, mirror)
                .replace(/^\/outer(?=\/|$)/u, path.join(workspace, "enclosing")),
            );
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...args],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        const resolve = () =>
          guard.resolveDirectoryReadPolicyPath({
            containerPath: "/data/docs",
            hostPath: path.join(source, "docs"),
            relativePath: "docs",
            writable: true,
          });
        await expect(resolve()).resolves.toMatchObject({
          policyPath: "/data/docs",
          additionalPolicyPaths: ["/mirror/docs"],
        });
        await fs.unlink(mirror);
        await fs.mkdir(path.join(mirror, "docs"), { recursive: true });
        await expect(resolve()).resolves.toBe("/data/docs");
        const shadow = path.join(workspace, "shadow");
        await fs.mkdir(shadow);
        await fs.symlink(path.join(source, "docs"), path.join(shadow, "docs"));
        const nestedGuard = new SandboxFsPathGuard({
          mountsByContainer: [
            { hostRoot: source, containerRoot: "/data", source: "workspace", writable: true },
            { hostRoot: workspace, containerRoot: "/outer", source: "bind", writable: false },
            { hostRoot: mirror, containerRoot: "/private/nested", source: "bind", writable: false },
          ],
          runCommand: async (script, options) => {
            if (!script.includes(" -ef ")) {
              return { stdout: Buffer.from("/data/docs\n") };
            }
            const args = (options?.args ?? []).map((arg) =>
              arg
                .replace(/^\/data(?=\/|$)/u, source)
                .replace(/^\/outer\/source(?=\/|$)/u, shadow)
                .replace(/^\/outer(?=\/|$)/u, workspace),
            );
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...args],
              { encoding: "buffer" },
            );
            const states = [...stdout.toString()];
            for (const [index, arg] of args.slice(1).entries()) {
              if (arg === "/private/nested") {
                states[index] = "u";
              }
            }
            return { stdout: Buffer.from(states.join("")) };
          },
        });
        await expect(
          nestedGuard.resolveDirectoryReadPolicyPath({
            containerPath: "/data/docs",
            hostPath: path.join(source, "docs"),
            relativePath: "docs",
            writable: true,
          }),
        ).resolves.toMatchObject({
          policyPath: "/data/docs",
          additionalPolicyPaths: ["/outer/source/docs"],
        });
        const enclosing = path.join(workspace, "enclosing");
        await fs.symlink(workspace, enclosing);
        const outer = new SandboxFsPathGuard({
          mountsByContainer: [
            { hostRoot: source, containerRoot: "/data", source: "workspace", writable: true },
            {
              hostRoot: enclosing,
              canonicalHostRoot: enclosing,
              containerRoot: "/outer",
              source: "bind",
              writable: false,
            },
          ],
          runCommand: async (script, options) => {
            if (!script.includes(" -ef ")) {
              return { stdout: Buffer.from("/data/docs\n") };
            }
            const args = (options?.args ?? []).map((arg) =>
              arg
                .replace(/^\/data(?=\/|$)/u, source)
                .replace(/^\/mirror(?=\/|$)/u, mirror)
                .replace(/^\/outer(?=\/|$)/u, path.join(workspace, "enclosing")),
            );
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...args],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        await expect(
          outer.resolveDirectoryReadPolicyPath({
            containerPath: "/data/docs",
            hostPath: path.join(source, "docs"),
            relativePath: "docs",
            writable: true,
          }),
        ).resolves.toMatchObject({
          policyPath: "/data/docs",
          additionalPolicyPaths: ["/outer/source/docs"],
        });
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves backend refusals at alias verification after successful directory lookup",
    async () => {
      await withTempDir("directory-refusal-", async (root) => {
        const source = await fs.realpath(root);
        const docs = path.join(source, "docs");
        await fs.mkdir(docs);
        for (const fields of [
          { code: "GATEWAY_STATE_OWNER_REQUIRED" },
          { code: "SANDBOX_RUNTIME_REMOVING" },
          { sandboxDaemonFailure: "SANDBOX_DOCKER_DAEMON" },
          { sandboxLaunchFailure: "SANDBOX_DOCKER_EXECUTE" },
          { code: "INVALID_CONFIG", engineId: "docker" },
          { code: "INVALID_CONFIG", engineId: "podman" },
        ]) {
          const refusal = Object.assign(new Error("private backend details"), fields);
          let lookupSucceeded = false;
          const guard = new SandboxFsPathGuard({
            mountsByContainer: [
              { hostRoot: source, containerRoot: source, source: "workspace", writable: true },
              {
                hostRoot: docs,
                containerRoot: path.join(source, "alias"),
                source: "bind",
                writable: false,
              },
            ],
            runCommand: async (script, options) => {
              if (script.includes(" -ef ")) {
                expect(lookupSucceeded).toBe(true);
                throw refusal;
              }
              const { stdout } = await promisify(execFile)(
                "/bin/sh",
                ["-c", script, "guest", ...(options?.args ?? [])],
                { encoding: "buffer" },
              );
              lookupSucceeded = true;
              return { stdout };
            },
          });
          await expect(
            guard.resolveDirectoryReadPolicyPath({
              containerPath: docs,
              hostPath: docs,
              relativePath: "docs",
              writable: true,
            }),
          ).rejects.toBe(refusal);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks missing host bind names in the guest and fails closed on uncertain results",
    async () => {
      await withTempDir("directory-detached-", async (root) => {
        const source = await fs.realpath(root);
        const docs = path.join(source, "docs");
        const guest = path.join(source, "guest");
        const missing = path.join(source, "missing-host");
        let failCommand = false;
        const file = path.join(source, "ordinary-file");
        const decoy = path.join(source, "decoy");
        await fs.writeFile(file, "plain", { mode: 0o644 });
        await fs.mkdir(path.join(decoy, "docs"), { recursive: true });
        await fs.mkdir(docs);
        let uncertain = false;
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            { hostRoot: source, containerRoot: source, source: "workspace", writable: true },
            { hostRoot: missing, containerRoot: guest, source: "bind", writable: false },
            { hostRoot: file, containerRoot: file, source: "bind", writable: false },
            // The host projects docs under decoy; the guest sees a different directory there.
            { hostRoot: source, containerRoot: decoy, source: "bind", writable: false },
          ],
          runCommand: async (script, options) => {
            if (failCommand && script.includes(" -ef ")) {
              throw new Error("guest command failed: private path");
            }
            if (uncertain && script.includes(" -ef ")) {
              return { stdout: Buffer.from("?") };
            }
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...(options?.args ?? [])],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        const resolve = () =>
          guard.resolveDirectoryReadPolicyPath({
            containerPath: docs,
            hostPath: docs,
            relativePath: "docs",
            writable: true,
          });
        await fs.mkdir(missing);
        await expect(resolve()).resolves.toBe(docs);
        await fs.rmdir(missing);
        await expect(resolve()).resolves.toBe(docs);
        failCommand = true;
        await expect(resolve()).rejects.toThrow(/^Cannot verify directory identity$/);
        failCommand = false;
        await fs.symlink(docs, guest);
        await expect(resolve()).resolves.toMatchObject({
          policyPath: docs,
          additionalPolicyPaths: [guest],
        });
        uncertain = true;
        await expect(resolve()).rejects.toThrow("Cannot verify directory identity");
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "requires positive guest evidence when the requested host bind disappears",
    async () => {
      await withTempDir("live-guest-", async (root) => {
        const base = await fs.realpath(root);
        const guest = path.join(base, "guest");
        const missing = path.join(base, "missing");
        const other = path.join(base, "other");
        await fs.mkdir(path.join(guest, "docs"), { recursive: true });
        await fs.mkdir(other);
        await fs.symlink(path.join(guest, "docs"), path.join(other, "docs"));
        let uncertain = false;
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            { hostRoot: missing, containerRoot: guest, source: "workspace", writable: true },
            { hostRoot: other, containerRoot: other, source: "bind", writable: false },
          ],
          runCommand: async (script, options) => {
            if (uncertain && script.includes(" -ef ")) {
              return { stdout: Buffer.from("n".repeat((options?.args?.length ?? 1) - 1)) };
            }
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...(options?.args ?? [])],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        const resolve = () =>
          guard.resolveDirectoryReadPolicyPath({
            containerPath: path.join(guest, "docs"),
            hostPath: path.join(missing, "docs"),
            relativePath: "docs",
            writable: true,
          });
        await expect(resolve()).resolves.toMatchObject({
          policyPath: path.join(guest, "docs"),
          additionalPolicyPaths: [path.join(other, "docs")],
        });
        uncertain = true;
        await expect(resolve()).rejects.toThrow("Cannot verify directory identity");
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not descend into unrelated inaccessible binds",
    async () => {
      await withTempDir("directory-unrelated-", async (root) => {
        const base = await fs.realpath(root);
        const workspace = path.join(base, "workspace");
        const unrelated = path.join(base, "locked");
        const reports = path.join(workspace, "reports");
        await fs.mkdir(reports, { recursive: true });
        await fs.mkdir(unrelated, { mode: 0o000 });
        const probes: string[] = [];
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            { hostRoot: workspace, containerRoot: workspace, source: "workspace", writable: true },
            { hostRoot: unrelated, containerRoot: unrelated, source: "bind", writable: false },
          ],
          runCommand: async (script, options) => {
            if (script.includes(" -ef ")) {
              probes.push(...(options?.args ?? []));
            }
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...(options?.args ?? [])],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        try {
          await expect(
            guard.resolveDirectoryReadPolicyPath({
              containerPath: reports,
              hostPath: reports,
              relativePath: "reports",
              writable: true,
            }),
          ).resolves.toBe(reports);
          expect(probes).toContain(reports);
          expect(probes.some((name) => name.startsWith(unrelated + "/"))).toBe(false);
        } finally {
          await fs.chmod(unrelated, 0o700);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "uses live alias roots after host replacement without descending into detached unrelated binds",
    async () => {
      await withTempDir("directory-live-alias-", async (root) => {
        const base = await fs.realpath(root);
        const workspace = path.join(base, "workspace");
        const alias = path.join(base, "alias");
        const locked = path.join(base, "locked");
        const reports = path.join(workspace, "reports");
        await fs.mkdir(reports, { recursive: true });
        await fs.mkdir(alias);
        await fs.mkdir(locked, { mode: 0o000 });
        const probes: string[] = [];
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            {
              hostRoot: workspace,
              containerRoot: "/workspace",
              source: "workspace",
              writable: true,
            },
            { hostRoot: alias, containerRoot: "/alias", source: "bind", writable: false },
            { hostRoot: locked, containerRoot: "/locked", source: "bind", writable: false },
          ],
          runCommand: async (script, options) => {
            if (!script.includes(" -ef ")) {
              return { stdout: Buffer.from("/workspace/reports\n") };
            }
            const args = (options?.args ?? []).map((name) => {
              probes.push(name);
              return name
                .replace(/^\/(workspace|alias)(?=\/|$)/u, workspace)
                .replace(/^\/locked(?=\/|$)/u, locked + "-live");
            });
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...args],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        await fs.rename(locked, locked + "-live");
        await fs.rename(alias, alias + "-old");
        await fs.mkdir(alias);
        try {
          await expect(
            guard.resolveDirectoryReadPolicyPath({
              containerPath: "/workspace/reports",
              hostPath: reports,
              relativePath: "reports",
              writable: true,
            }),
          ).resolves.toEqual({
            policyPath: "/workspace/reports",
            pinnedPath: "/workspace/reports",
            additionalPolicyPaths: ["/alias/reports"],
          });
          expect(probes).toContain("/alias/reports");
          expect(probes.some((name) => name.startsWith("/locked/"))).toBe(false);
        } finally {
          await fs.chmod(locked + "-live", 0o700);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "uses the live workspace suffix without descending into an unrelated private subtree",
    async () => {
      await withTempDir("live-workspace-layout-", async (root) => {
        const base = await fs.realpath(root);
        const workspace = path.join(base, "workspace");
        const live = path.join(base, "retained");
        const other = path.join(base, "other");
        const privateDir = path.join(other, "reports");
        await fs.mkdir(path.join(workspace, "reports", "weekly"), { recursive: true });
        await fs.mkdir(other);
        await fs.mkdir(privateDir, { mode: 0o000 });
        const probes: string[] = [];
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            {
              hostRoot: workspace,
              containerRoot: "/workspace",
              source: "workspace",
              writable: true,
            },
            {
              hostRoot: path.join(base, "alias"),
              containerRoot: "/alias",
              source: "bind",
              writable: false,
            },
            { hostRoot: other, containerRoot: "/other", source: "bind", writable: false },
          ],
          runCommand: async (script, options) => {
            if (!script.includes(" -ef ")) {
              return { stdout: Buffer.from("/workspace/reports/weekly\n") };
            }
            const args = (options?.args ?? []).map((name) => {
              probes.push(name);
              return name
                .replace(/^\/(workspace|alias)(?=\/|$)/u, live)
                .replace(/^\/other(?=\/|$)/u, other);
            });
            const { stdout } = await promisify(execFile)(
              "/bin/sh",
              ["-c", script, "guest", ...args],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        await fs.rename(workspace, live);
        await fs.mkdir(path.join(workspace, "replacement"), { recursive: true });
        await fs.symlink("replacement", path.join(workspace, "reports"));
        try {
          await expect(
            guard.resolveDirectoryReadPolicyPath({
              containerPath: "/workspace/reports/weekly",
              hostPath: path.join(workspace, "reports/weekly"),
              relativePath: "reports/weekly",
              writable: true,
            }),
          ).resolves.toEqual({
            policyPath: "/workspace/reports/weekly",
            pinnedPath: "/workspace/reports/weekly",
            additionalPolicyPaths: ["/alias/reports/weekly"],
          });
          expect(probes).not.toContain("/other/reports/weekly");
          expect(probes).not.toContain("/alias/replacement/weekly");
        } finally {
          await fs.chmod(privateDir, 0o700);
        }
      });
    },
  );

  it("checks equivalent visible directory mappings but excludes shadowed paths", async () => {
    await withTempDir("openclaw-directory-mappings-", async (root) => {
      const workspace = path.join(root, "workspace");
      const shared = path.join(workspace, "shared");
      const other = path.join(root, "other");
      await fs.mkdir(shared, { recursive: true });
      await fs.mkdir(other);
      const bridge = createSandboxFsBridge({
        sandbox: mountedSandbox(workspace, {
          binds: [`${shared}:/data:ro`, `${workspace}:/mirror:ro`, `${other}:/mirror/shared:ro`],
        }),
      });
      mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/data\n"));
      mockedExecDockerRaw.mockImplementationOnce(async (args) => {
        const candidates = args.slice(8);
        // Probe the visible nested bind once, not the shadowed projection from /mirror.
        expect(candidates.filter((name) => name === "/mirror/shared")).toHaveLength(1);
        return dockerExecResult(
          candidates
            .map((name) => (name === "/data" || name === "/workspace/shared" ? "y" : "n"))
            .join(""),
        );
      });
      await expect(bridge.resolveDirectoryReadPolicyPath!({ filePath: "/data" })).resolves.toEqual({
        policyPath: "/data",
        pinnedPath: "/data",
        additionalPolicyPaths: ["/workspace/shared"],
      });
    });
  });

  it.runIf(process.platform !== "win32")(
    "authorizes mounted directories with shell builtins and rejects links and mount escapes",
    async () => {
      await withTempDir("openclaw-directory-policy-", async (root) => {
        const workspace = path.join(root, "workspace");
        await fs.mkdir(path.join(workspace, "real", "child\n"), { recursive: true });
        await fs.symlink("real", path.join(workspace, "alias"));
        await fs.symlink("..", path.join(workspace, "outside"));
        await fs.mkdir(path.join(root, "private"));
        const bridge = createSandboxFsBridge({
          sandbox: { ...mountedSandbox(workspace), containerWorkdir: workspace },
        });
        mockedExecDockerRaw.mockImplementation(async (args) => {
          const { stdout } = await promisify(execFile)(
            "/bin/sh",
            ["-c", getDockerScript(args), "directory-test", getDockerArg(args, 1)],
            { env: { PATH: "" } },
          );
          return dockerExecResult(stdout);
        });
        const resolve = (filePath: string) => bridge.resolveDirectoryReadPolicyPath!({ filePath });
        await expect(resolve("alias/child\n")).resolves.toBe(
          path.join(workspace, "real", "child\n"),
        );
        await expect(resolve("alias/")).resolves.toBeNull();
        await promisify(execFile)("mkfifo", [path.join(workspace, "pipe")]);
        await expect(resolve("pipe")).resolves.toBeNull();
        await fs.writeFile(path.join(workspace, "notes"), "file");
        await expect(resolve("x".repeat(300))).rejects.toThrow(/^File name too long$/);
        await fs.symlink("cycle", path.join(workspace, "cycle"));
        await expect(resolve("cycle/weekly")).rejects.toThrow(
          /^Too many levels of symbolic links$/,
        );
        await expect(resolve("notes/weekly")).rejects.toThrow(/^Not a directory$/);
        await expect(resolve("missing")).rejects.toThrow(/^No such file or directory$/);
        await expect(resolve("/outside-sandbox/reports")).rejects.toMatchObject({
          code: "SANDBOX_OUTSIDE_ROOT",
        });
        const refusal = resolve("outside/private");
        await expect(refusal).rejects.toMatchObject({ code: "SANDBOX_OUTSIDE_ROOT" });
        await expect(refusal).rejects.toThrow(
          /^Sandbox path escapes allowed mounts; cannot authorize directory reads$/,
        );
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "maps physical directories through host identity and rejects masked mounts",
    async () => {
      await withTempDir("openclaw-directory-identity-", async (workspace) => {
        await fs.mkdir(path.join(workspace, "real"));
        await fs.symlink("real", path.join(workspace, "host-alias"));
        const bridge = createSandboxFsBridge({
          sandbox: mountedSandbox(workspace),
          containerOnlyMounts: ["/workspace/masked"],
        });
        const resolve = () => bridge.resolveDirectoryReadPolicyPath!({ filePath: "requested" });
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/workspace/host-alias\n"));
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("yy"));
        await expect(resolve()).resolves.toEqual({
          policyPath: "/workspace/real",
          pinnedPath: "/workspace/host-alias",
          additionalPolicyPaths: ["/workspace/host-alias"],
        });
        // The replacement host symlink is not present in a retained workspace.
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/workspace/host-alias\n"));
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("yn"));
        await expect(resolve()).resolves.toBe("/workspace/host-alias");
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/workspace/masked/private\n"));
        await expect(resolve()).rejects.toMatchObject({ code: "SANDBOX_CONTAINER_ONLY" });
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/workspace/masked/private\n"));
        await expect(resolve()).rejects.toThrow(
          /^Sandbox path escapes allowed mounts; cannot authorize directory reads$/,
        );
        mockedExecDockerRaw.mockResolvedValueOnce({
          ...dockerExecResult(""),
          stdout: Buffer.concat([Buffer.from("/workspace/"), Buffer.from([255, 10])]),
        });
        await expect(resolve()).rejects.toThrow("Invalid UTF-8 directory identity");
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("denied"));
        await expect(resolve()).rejects.toThrow(/^Permission denied$/);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "filters OpenClaw ID keys in the mounted directory reached by an alias",
    async () => {
      await withTempDir("openclaw-id-mount-", async (root) => {
        const workspace = path.join(root, "workspace");
        const keys = path.join(root, "openclaw-id");
        await fs.mkdir(path.join(workspace, "cache"), { recursive: true });
        await fs.mkdir(keys);
        await fs.symlink("cache", path.join(workspace, "alias"));
        const bridge = createSandboxFsBridge({
          sandbox: mountedSandbox(workspace, { binds: [`${keys}:/workspace/cache:ro`] }),
        });
        mockContainerCanonicalPaths({ "/workspace/alias": "/workspace/cache" });
        const run = mockedExecDockerRaw.getMockImplementation()!;
        const ordinary = { name: "status.json", isDirectory: false };
        mockedExecDockerRaw.mockImplementation(async (args, options) =>
          getDockerArg(args, 1) === "readdir"
            ? dockerExecResult(
                JSON.stringify([ordinary, { name: "gateway-v2.key", isDirectory: false }]),
              )
            : run(args, options),
        );
        await expect(bridge.readDirectory!({ filePath: "alias" })).resolves.toEqual([ordinary]);
      });
    },
  );

  it("binds skill instructions to the source of the guarded workspace read", async () => {
    await withTempDir("openclaw-skill-source-", async (root) => {
      const workspaceDir = path.join(root, "workspace");
      const outsideDir = path.join(root, "outside");
      await fs.mkdir(workspaceDir);
      await fs.mkdir(outsideDir);
      await fs.writeFile(path.join(workspaceDir, "SKILL.md"), "Inside instructions");
      await fs.writeFile(path.join(outsideDir, "SKILL.md"), "Outside instructions");
      const alias = path.join(workspaceDir, "alias.md");
      await fs.symlink("SKILL.md", alias);
      const sandbox = mountedSandbox(workspaceDir, { binds: [`${outsideDir}:/data:ro`] });
      const bridge = createSandboxFsBridge({ sandbox });
      sandbox.fsBridge = bridge;
      mockContainerCanonicalPaths({ "/workspace/alias.md": "/workspace/SKILL.md" });
      const source = await bridge.readFileWithSource!({ filePath: "alias.md", maxBytes: 64 });
      expect(source).toEqual({
        data: Buffer.from("Inside instructions"),
        canonicalPath: "/workspace/SKILL.md",
        workspaceRelativePath: "SKILL.md",
      });
      await expect(bridge.readFile({ filePath: "alias.md", maxBytes: 2 })).rejects.toThrow(
        "exceeds",
      );
      const skill = {
        ...createCanonicalFixtureSkill({
          name: "guide",
          description: "Guide",
          filePath: alias,
          baseDir: workspaceDir,
          source: "workspace",
        }),
        readContent: "Cached content must not bypass the bridge",
      };
      sandbox.skillUsagePaths = [
        {
          skillName: "guide",
          skillSource: "workspace",
          skillFile: alias,
          readPath: alias,
        },
      ];
      const getSkills = bindHostSkillCatalog({
        workspaceDir,
        requiredRoot: workspaceDir,
        sandbox,
        readable: true,
        assertCurrent: () => {},
        snapshot: {
          prompt: "",
          skills: [{ name: "guide", skillKey: "guide" }],
          resolvedSkills: [],
          discoverySkills: [skill],
        },
      });
      const catalog = getSkills(null);
      await expect(readInstalledSkill(catalog, "guide")).resolves.toMatchObject({
        content: "Inside instructions",
      });
      await fs.unlink(alias);
      await fs.symlink("/data/SKILL.md", alias);
      mockContainerCanonicalPaths({ "/workspace/alias.md": "/data/SKILL.md" });
      const external = await bridge.readFileWithSource!({ filePath: "alias.md", maxBytes: 64 });
      expect(external).toEqual({
        data: Buffer.from("Outside instructions"),
        canonicalPath: "/data/SKILL.md",
      });
      await expect(bridge.readFile({ filePath: "alias.md" })).resolves.toEqual(external.data);
      await expect(readInstalledSkill(catalog, "guide")).rejects.toThrow(
        "escape the captured required workspace",
      );
    });
  });

  it("uses the last global/agent /data bind and its read-only access", async () => {
    await withTempDir("openclaw-effective-mounts-", async (workspaceDir) => {
      for (const name of ["A", "B"]) {
        await fs.mkdir(path.join(workspaceDir, name));
        await fs.writeFile(path.join(workspaceDir, name, "marker"), name);
      }
      const { docker } = resolveSandboxConfigForAgent(
        {
          agents: {
            defaults: {
              sandbox: { scope: "agent", docker: { binds: [`${workspaceDir}/A:/data:rw`] } },
            },
            entries: {
              test: { sandbox: { docker: { binds: [`${workspaceDir}/B:/data/:ro`] } } },
            },
          },
        },
        "test",
      );
      const sandbox = mountedSandbox(workspaceDir, docker);
      const bridge = createSandboxFsBridge({ sandbox });
      expect((await bridge.readFile({ filePath: "/data/marker" })).toString()).toBe("B");
      expect(bridge.resolvePath({ filePath: "/data/marker" }).hostPath).toBe(
        path.join(workspaceDir, "B/marker"),
      );
      expect(
        buildSandboxFsMounts(sandbox).filter((mount) => mount.containerRoot === "/data"),
      ).toHaveLength(1);
      expect(resolveWritableSandboxBindHostRoots(docker.binds)).toEqual([]);
      await expect(bridge.writeFile({ filePath: "/data/marker", data: "changed" })).rejects.toThrow(
        "read-only",
      );
      expectOnlyCanonicalPathCommands();
      expect(await fs.readFile(path.join(workspaceDir, "A/marker"), "utf8")).toBe("A");
    });
  });

  it("refuses configured tmpfs and symlink aliases while allowing a deeper bind", async () => {
    await withTempDir("openclaw-effective-mounts-", async (workspaceDir) => {
      await fs.mkdir(path.join(workspaceDir, "cache"));
      await fs.mkdir(path.join(workspaceDir, "export"));
      await fs.writeFile(path.join(workspaceDir, "cache/marker"), "HIDDEN");
      await fs.writeFile(path.join(workspaceDir, "export/marker"), "VISIBLE");
      await fs.symlink("cache/marker", path.join(workspaceDir, "alias"));
      const sandbox = mountedSandbox(workspaceDir, {
        tmpfs: ["/workspace/cache:rw"],
        binds: [`${workspaceDir}/export:/workspace/cache/export:ro`],
      });
      const bridge = createSandboxFsBridge({ sandbox });
      mockContainerCanonicalPaths({ "/workspace/alias": "/workspace/cache/marker" });
      for (const filePath of [
        "cache/marker",
        "/workspace/cache/marker",
        path.join(workspaceDir, "cache/marker"),
        "alias",
      ]) {
        await expect(bridge.readFile({ filePath })).rejects.toThrow("container-only");
      }
      expect((await bridge.readFile({ filePath: "cache/export/marker" })).toString()).toBe(
        "VISIBLE",
      );
      await expect(
        bridge.writeFile({ filePath: "cache/export/marker", data: "changed" }),
      ).rejects.toThrow("read-only");
      expectOnlyCanonicalPathCommands();
    });
  });

  it.runIf(process.platform !== "win32")(
    "uses container endpoints for reads, access, and identity across symlink hops",
    async () => {
      await withTempDir("openclaw-effective-mounts-", async (root) => {
        const workspaceDir = path.join(root, "workspace");
        const replacement = path.join(root, "replacement");
        await fs.mkdir(path.join(workspaceDir, "cache"), { recursive: true });
        await fs.mkdir(replacement);
        await fs.writeFile(path.join(workspaceDir, "visible.txt"), "A");
        await fs.symlink("../visible.txt", path.join(workspaceDir, "cache/hop"));
        await fs.symlink("cache/hop", path.join(workspaceDir, "alias"));
        await fs.symlink("/data/hop", path.join(workspaceDir, "absolute-alias"));
        await fs.writeFile(path.join(replacement, "hop"), "B");
        await fs.symlink("hop", path.join(replacement, "data-link"));
        const bridge = createSandboxFsBridge({
          sandbox: mountedSandbox(workspaceDir, {
            binds: [`${replacement}:/workspace/cache:ro`, `${replacement}:/data:ro`],
          }),
        });
        mockContainerCanonicalPaths({
          "/workspace/alias": "/workspace/cache/hop",
          "/workspace/absolute-alias": "/data/hop",
          "/data/data-link": "/data/hop",
        });
        for (const filePath of ["alias", "absolute-alias", "/workspace/cache/hop", "/data/hop"]) {
          expect((await bridge.readFile({ filePath })).toString()).toBe("B");
          await expect(bridge.stat({ filePath })).resolves.not.toBeNull();
          expect(await resolveSandboxFileMutationQueueKey({ bridge, root: "r", filePath })).toBe(
            `r\0${path.join(replacement, "hop")}`,
          );
        }
        expect(await bridge.resolveReadPolicyPath!({ filePath: "alias" })).toBe(
          "/workspace/cache/hop",
        );
        expect(await bridge.resolveReadPolicyPath!({ filePath: "absolute-alias" })).toBe(
          "/data/hop",
        );
        expect(await bridge.resolveReadPolicyPath!({ filePath: "/data/hop" })).toBe("/data/hop");
        expect(await bridge.resolveReadPolicyPath!({ filePath: "/data/data-link" })).toBe(
          "/data/hop",
        );
        await expect(
          bridge.stat({
            filePath: "alias",
            expectedPolicyPath: await bridge.resolveReadPolicyPath!({ filePath: "alias" }),
          }),
        ).resolves.toMatchObject({
          type: "file",
          size: 1,
          mtimeMs: Math.trunc((await fs.stat(path.join(replacement, "hop"))).mtimeMs),
        });
        await expect(
          bridge.readFile({
            filePath: "absolute-alias",
            expectedPolicyPath: "/workspace/cache/hop",
          }),
        ).rejects.toThrow("changed after authorization");
        await expect(
          bridge.readFile({ filePath: "/data/hop", expectedPolicyPath: "/workspace/cache/hop" }),
        ).rejects.toThrow("changed after authorization");
        await expect(
          bridge.stat({ filePath: "/data/hop", expectedPolicyPath: "/workspace/cache/hop" }),
        ).rejects.toThrow("changed after authorization");
        await expect(
          bridge.stat({ filePath: "/data/hop", expectedPolicyPath: "" }),
        ).rejects.toThrow("changed after authorization");
        expect(await fs.readFile(path.join(workspaceDir, "visible.txt"), "utf8")).toBe("A");
        expect(
          mockedOpenRootFile.mock.calls.every(
            ([request]) => request.absolutePath === path.join(replacement, "hop"),
          ),
        ).toBe(true);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "closes the pinned descriptor if a literal-backslash path changes backing after resolution",
    async () => {
      const target = "a\\b";
      const other = "a/b";
      await withTempDir("openclaw-effective-mounts-", async (workspaceDir) => {
        await fs.mkdir(path.dirname(path.join(workspaceDir, other)), { recursive: true });
        await fs.writeFile(path.join(workspaceDir, target), "VISIBLE");
        await fs.writeFile(path.join(workspaceDir, other), "HIDDEN");
        const bridge = createSandboxFsBridge({
          sandbox: mountedSandbox(workspaceDir),
        });
        const open = mockedOpenRootFile.getMockImplementation()!;
        let fd: number | undefined;
        let closeCallOffset = 0;
        using close = vi.spyOn(fsSync, "close");

        mockedOpenRootFile.mockImplementationOnce(async (request) => {
          await fs.unlink(path.join(workspaceDir, target));
          await fs.symlink(other, path.join(workspaceDir, target));
          const result = await open(request);
          if (result.ok) {
            fd = result.fd;
            closeCallOffset = close.mock.calls.length;
          }
          return result;
        });
        await expect(
          bridge.readFile({ filePath: path.join(workspaceDir, target) }),
        ).rejects.toThrow("hidden by another mount");
        expect(fd).toBeDefined();
        const closeIndex = close.mock.calls.findIndex(
          ([descriptor], index) => index >= closeCallOffset && descriptor === fd,
        );
        expect(closeIndex).toBeGreaterThanOrEqual(closeCallOffset);
        expect(close.mock.results[closeIndex]).toEqual({ type: "return", value: undefined });
        expect(await fs.readFile(path.join(workspaceDir, other), "utf8")).toBe("HIDDEN");
        expectOnlyCanonicalPathCommands();
      });
    },
  );

  it.runIf(process.platform !== "win32").each(["readFile", "stat"] as const)(
    "rejects a denied descriptor after its admitted path is retargeted through %s",
    async (action) => {
      await withTempDir("openclaw-effective-mounts-", async (workspaceDir) => {
        await fs.writeFile(path.join(workspaceDir, "visible"), "VISIBLE");
        await fs.writeFile(path.join(workspaceDir, "hidden"), "HIDDEN");
        const bridge = createSandboxFsBridge({
          sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
        });
        mockContainerCanonicalPaths({ "/workspace/alias": "/workspace/hidden" });
        const open = mockedOpenRootFile.getMockImplementation()!;
        mockedOpenRootFile.mockImplementationOnce(async (request) => {
          const opened = await open(request);
          await fs.unlink(path.join(workspaceDir, "hidden"));
          await fs.symlink("visible", path.join(workspaceDir, "hidden"));
          return opened;
        });

        await expect(
          bridge[action]({ filePath: "alias", expectedPolicyPath: "/workspace/visible" }),
        ).rejects.toThrow("changed after authorization");
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "reads a workspace whose root contains a literal backslash",
    async () => {
      await withTempDir("openclaw-effective-mounts-", async (root) => {
        const workspaceDir = path.join(root, "workspace\\part");
        const decoy = path.join(root, "workspace/part");
        await fs.mkdir(workspaceDir);
        await fs.mkdir(decoy, { recursive: true });
        await fs.writeFile(path.join(workspaceDir, "marker"), "LITERAL_ROOT");
        await fs.writeFile(path.join(decoy, "marker"), "SLASH_ROOT_DECOY");
        const bridge = createSandboxFsBridge({
          sandbox: mountedSandbox(workspaceDir),
        });
        expect((await bridge.readFile({ filePath: "marker" })).toString()).toBe("LITERAL_ROOT");
        expect(
          await resolveSandboxFileMutationQueueKey({ bridge, root: "r", filePath: "marker" }),
        ).toBe(`r\0${path.join(workspaceDir, "marker")}`);
        expect(await fs.readFile(path.join(decoy, "marker"), "utf8")).toBe("SLASH_ROOT_DECOY");
      });
    },
  );

  it.runIf(process.platform === "darwin")("uses physical casing for read policy", async () => {
    await withTempDir("openclaw-effective-mounts-", async (root) => {
      const workspaceDir = path.join(root, "Workspace");
      await fs.mkdir(path.join(workspaceDir, "Private"), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, "Private/secret.txt"), "secret");
      try {
        await fs.stat(path.join(workspaceDir, "private/SECRET.txt"));
      } catch {
        return;
      }
      const bridge = createSandboxFsBridge({
        sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
      });

      expect(await bridge.resolveReadPolicyPath!({ filePath: "private/SECRET.txt" })).toBe(
        "/workspace/Private/secret.txt",
      );
    });
  });

  it("keeps container-only identity separate from hidden host bytes without authorizing reads", async () => {
    await withTempDir("openclaw-effective-mounts-", async (workspaceDir) => {
      await fs.mkdir(path.join(workspaceDir, "cache"));
      await fs.writeFile(path.join(workspaceDir, "cache/value"), "HIDDEN");
      const bridge = createSandboxFsBridge({
        sandbox: mountedSandbox(workspaceDir, {
          tmpfs: ["/workspace/cache"],
        }),
      });
      mockContainerCanonicalPaths({
        "/workspace/alias": "/workspace/cache/value",
        "/workspace/outside": "/outside/value",
      });
      for (const [filePath, canonical] of [
        ["alias", "/workspace/cache/value"],
        ["outside", "/outside/value"],
      ] as const) {
        expect(await resolveSandboxFileMutationQueueKey({ bridge, root: "r", filePath })).toBe(
          `r\0container:${canonical}`,
        );
        await expect(bridge.readFile({ filePath })).rejects.toThrow(
          /container-only|escapes allowed mounts/,
        );
      }
      expect(mockedOpenRootFile).not.toHaveBeenCalled();
    });
  });

  it.runIf(process.platform !== "win32")(
    "preserves canonical path bytes and unresolved-link identity with the real shell",
    async () => {
      await withTempDir("openclaw-effective-mounts-", async (workspaceDir) => {
        await fs.symlink("missing/target", path.join(workspaceDir, "dangling"));
        await fs.symlink("loop", path.join(workspaceDir, "loop"));
        await fs.mkdir(path.join(workspaceDir, "directory\n"));
        await fs.symlink("missing/target", path.join(workspaceDir, "directory\n/dangling\n"));
        await fs.writeFile(path.join(workspaceDir, "value\n"), "VISIBLE_NEWLINE_TARGET");
        await fs.writeFile(path.join(workspaceDir, "value"), "WRONG_TRIMMED_SIBLING");
        await fs.symlink("value\n", path.join(workspaceDir, "alias"));
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            {
              hostRoot: workspaceDir,
              containerRoot: workspaceDir,
              writable: true,
              source: "workspace",
            },
          ],
          runCommand: async (script, options) => {
            const { stdout } = await promisify(execFile)(
              "sh",
              ["-c", script, "identity-test", ...(options?.args ?? [])],
              { encoding: "buffer" },
            );
            return { stdout };
          },
        });
        const aliasPath = path.join(workspaceDir, "alias");
        const aliasTarget = {
          containerPath: aliasPath,
          hostPath: aliasPath,
          relativePath: "alias",
          writable: true,
        };
        const opened = await guard.openReadableFile(aliasTarget);
        try {
          expect(fsSync.readFileSync(opened.fd, "utf8")).toBe("VISIBLE_NEWLINE_TARGET");
        } finally {
          fsSync.closeSync(opened.fd);
        }
        expect(await guard.resolveFileIdentity(aliasTarget)).toBe(
          path.join(workspaceDir, "value\n"),
        );
        for (const relativePath of [
          "",
          "dangling",
          "loop",
          "missing/leaf",
          "missing\n/leaf\n",
          "directory\n/missing\n/leaf\n",
          "directory\n/dangling\n",
        ]) {
          const filePath = path.join(workspaceDir, relativePath);
          const target = {
            containerPath: filePath,
            hostPath: filePath,
            relativePath,
            writable: true,
          };
          expect(await guard.resolveFileIdentity(target)).toBe(filePath);
        }
        const danglingPath = path.join(workspaceDir, "directory\n/dangling\n");
        const danglingTarget = {
          containerPath: danglingPath,
          hostPath: danglingPath,
          relativePath: "directory\n/dangling\n",
          writable: true,
        };
        await expect(guard.openReadableFile(danglingTarget)).rejects.toThrow();
        expect(await guard.resolveAnchoredSandboxEntry(danglingTarget, "unlink files")).toEqual({
          canonicalParentPath: path.join(workspaceDir, "directory\n"),
          basename: "dangling\n",
        });
        expect((await fs.lstat(path.join(workspaceDir, "dangling"))).isSymbolicLink()).toBe(true);
        expect((await fs.lstat(path.join(workspaceDir, "loop"))).isSymbolicLink()).toBe(true);
        expect((await fs.lstat(danglingPath)).isSymbolicLink()).toBe(true);
        expect(await fs.readFile(path.join(workspaceDir, "value"), "utf8")).toBe(
          "WRONG_TRIMMED_SIBLING",
        );
      });
    },
  );

  it.each(["same", ...(process.platform === "win32" ? [] : ["canonical"])])(
    "keeps the default workspace alias ahead of a %s custom source",
    async (source) => {
      await withTempDir("openclaw-effective-mounts-", async (root) => {
        const actualWorkspace = path.join(root, "project/work");
        const workspaceDir = source === "canonical" ? path.join(root, "ws") : actualWorkspace;
        const replacement = path.join(root, "replacement");
        await fs.mkdir(actualWorkspace, { recursive: true });
        if (workspaceDir !== actualWorkspace) {
          await fs.symlink(actualWorkspace, workspaceDir, "dir");
        }
        await fs.mkdir(replacement);
        await fs.writeFile(path.join(workspaceDir, "marker"), "HIDDEN");
        await fs.writeFile(path.join(replacement, "marker"), "VISIBLE");
        const sandbox = mountedSandbox(workspaceDir, {
          binds: [
            ...(source === "canonical" ? [] : [`${actualWorkspace}:/data:rw`]),
            `${replacement}:/workspace:ro`,
          ],
        });
        const bridge = createSandboxFsBridge({ sandbox });
        for (const filePath of [
          "marker",
          path.join(workspaceDir, "marker"),
          "/workspace/marker",
          ...(source === "canonical" ? [path.join(actualWorkspace, "marker")] : []),
        ]) {
          expect((await bridge.readFile({ filePath })).toString()).toBe("VISIBLE");
          await expect(bridge.writeFile({ filePath, data: "changed" })).rejects.toThrow(
            "read-only",
          );
        }
        if (source !== "canonical") {
          expect(
            (
              await bridge.readFile({
                filePath: "/data/marker",
              })
            ).toString(),
          ).toBe("HIDDEN");
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves distinct whitespace in bind sources and destinations",
    async () => {
      await withTempDir("openclaw-effective-mounts-", async (workspaceDir) => {
        for (const name of ["A", "B "]) {
          await fs.mkdir(path.join(workspaceDir, name));
          await fs.writeFile(path.join(workspaceDir, name, "marker"), name);
        }
        const sandbox = mountedSandbox(workspaceDir, {
          binds: [`${workspaceDir}/A:/data:ro`, `${workspaceDir}/B :/data :rw`],
        });
        const bridge = createSandboxFsBridge({ sandbox });
        expect((await bridge.readFile({ filePath: "/data/marker" })).toString()).toBe("A");
        expect((await bridge.readFile({ filePath: "/data /marker" })).toString()).toBe("B ");
        expect(bridge.resolvePath({ filePath: "/data " }).hostPath).toBe(
          path.join(workspaceDir, "B "),
        );
        expect(resolveWritableSandboxBindHostRoots(sandbox.docker.binds)).toEqual([
          path.join(workspaceDir, "B "),
        ]);
        mockedExecDockerRaw.mockImplementation(async (args) => {
          if (getDockerScript(args).includes('readlink -n -f -- "$cursor"')) {
            return dockerExecResult(`${getDockerArg(args, 1)}\n`);
          }
          return dockerExecResult(getDockerArg(args, 1) === "readdir" ? "[]" : "");
        });
        await bridge.writeFile({ filePath: "/data /marker", data: "updated" });
        await bridge.readDirectory!({ filePath: "/data " });
        for (const operation of ["write", "readdir"]) {
          const call = mockedExecDockerRaw.mock.calls.find(
            ([args]) => getDockerArg(args, 1) === operation,
          );
          expect(call).toBeDefined();
          expect(getDockerArg(call![0], 2)).toBe("/data ");
          expect(getDockerArg(call![0], 3)).toBe("");
        }
        await expect(
          bridge.writeFile({ filePath: "/data/marker", data: "denied" }),
        ).rejects.toThrow("read-only");
      });
    },
  );
});
