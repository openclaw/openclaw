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

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "distinguishes missing and non-searchable listing paths",
    async () => {
      await withTempDir("listing-access-", async (root) => {
        const locked = path.join(root, "locked");
        await fs.mkdir(path.join(locked, "child"), { recursive: true });
        const bridge = createSandboxFsBridge({ sandbox: mountedSandbox(root) });
        await fs.symlink("absent", path.join(root, "dangling"));
        await fs.symlink("locked/child", path.join(root, "inaccessible"));
        await fs.symlink("loop", path.join(root, "loop"));
        await fs.chmod(locked, 0);
        try {
          for (const [filePath, code] of [
            ["dangling/child", "ENOENT"],
            ["inaccessible/child", "EACCES"],
            ["loop/child", "Cannot resolve directory link"],
            ["missing", "ENOENT"],
            ["missing/child", "ENOENT"],
            ["locked", "EACCES"],
            ["locked/child", "EACCES"],
          ] as const) {
            mockedExecDockerRaw.mockImplementationOnce(async (args) => {
              await promisify(execFile)(
                "/bin/sh",
                ["-c", getDockerScript(args), "guest", path.join(root, filePath)],
                {
                  env: {
                    PATH: ["missing", "locked"].includes(filePath.split("/")[0] ?? "")
                      ? ""
                      : "/usr/bin:/bin",
                  },
                },
              );
              throw new Error("Unexpected successful directory preparation");
            });
            await expect(bridge.prepareDirectoryListing!({ filePath })).rejects.toMatchObject({
              stderr: code + "\n",
            });
          }
        } finally {
          await fs.chmod(locked, 0o755);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "diagnoses a regular file ancestor during mounted listing preparation with shell built-ins",
    async () => {
      await withTempDir("listing-parent-", async (root) => {
        await fs.writeFile(path.join(root, "note"), "file");
        const bridge = createSandboxFsBridge({ sandbox: mountedSandbox(root) });
        mockedExecDockerRaw.mockImplementationOnce(async (args) => {
          await promisify(execFile)(
            "/bin/sh",
            ["-c", getDockerScript(args), "guest", path.join(root, "note/child/nested")],
            { env: { PATH: "" } },
          );
          throw new Error("Unexpected successful directory preparation");
        });
        await expect(
          bridge.prepareDirectoryListing!({ filePath: "note/child/nested" }),
        ).rejects.toMatchObject({ stderr: expect.stringContaining("ENOTDIR") });
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "filters protected guest names on a differently named host bind",
    async () => {
      await withTempDir("guest-keys-", async (root) => {
        const workspace = path.join(root, "workspace");
        const backing = path.join(root, "ordinary");
        await fs.mkdir(workspace);
        await fs.mkdir(backing);
        const bridge = createSandboxFsBridge({
          sandbox: mountedSandbox(workspace, { binds: [`${backing}:/workspace/openclaw-id:ro`] }),
        });
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/workspace/openclaw-id\n"));
        const listing = await bridge.prepareDirectoryListing!({ filePath: "openclaw-id" });
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("fgateway.key\0fstatus.json\0"));
        await expect(listing.readEntries()).resolves.toEqual([
          { name: "status.json", isFile: true, isDirectory: false },
        ]);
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
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/workspace/cache\n"));
        const listing = await bridge.prepareDirectoryListing!({ filePath: "alias" });
        expect(listing.policyPaths).toContain("/workspace/cache");
        const [firstCall] = mockedExecDockerRaw.mock.calls;
        if (!firstCall) {
          throw new Error("Expected a directory preparation command");
        }
        const script = getDockerScript(firstCall[0]);
        expect(script).toContain("pwd -P");
        expect(script).not.toContain("readlink");
        mockedExecDockerRaw.mockResolvedValueOnce({
          ...dockerExecResult(""),
          stdout: Buffer.concat([
            Buffer.from("fgateway-v2.key\0"),
            Buffer.from([102, 255, 0]),
            Buffer.from("fstatus.json\0"),
          ]),
        });
        await expect(listing.readEntries()).resolves.toEqual([
          { name: "status.json", isFile: true, isDirectory: false },
        ]);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks the guest directory spelling alongside its host aliases without listing for copy",
    async () => {
      await withTempDir("openclaw-directory-policy-", async (workspace) => {
        const actual = path.join(workspace, "actual");
        await fs.mkdir(actual);
        await fs.symlink("actual", path.join(workspace, "guest"));
        const bridge = createSandboxFsBridge({
          sandbox: mountedSandbox(workspace, { binds: [`${actual}:/data:ro`] }),
        });
        mockedExecDockerRaw.mockResolvedValueOnce(dockerExecResult("/workspace/guest\n"));
        const listing = await bridge.prepareDirectoryListing!({ filePath: "alias" });

        expect(listing.policyPaths).toEqual(
          expect.arrayContaining(["/workspace/actual", "/data", "/workspace/guest"]),
        );
        expect(mockedExecDockerRaw).toHaveBeenCalledTimes(1);
        const [firstCall] = mockedExecDockerRaw.mock.calls;
        if (!firstCall) {
          throw new Error("Expected a directory preparation command");
        }
        const script = getDockerScript(firstCall[0]);
        expect(script).toContain("pwd -P");
        expect(script).not.toContain("readlink");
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

  it("returns all policy paths for overlapping mounted roots", async () => {
    await withTempDir("openclaw-overlapping-policy-", async (workspace) => {
      await fs.mkdir(path.join(workspace, "team/inbox"), { recursive: true });
      const bridge = createSandboxFsBridge({
        sandbox: mountedSandbox(workspace, { binds: [`${workspace}:/data:rw`] }),
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths!({ filePath: "team/inbox" }),
      ).resolves.toEqual(expect.arrayContaining(["/workspace/team/inbox", "/data/team/inbox"]));
    });
  });

  it("excludes policy paths shadowed by deeper mounts", async () => {
    await withTempDir("openclaw-shadowed-policy-", async (root) => {
      const workspace = path.join(root, "workspace");
      const other = path.join(root, "other");
      await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
      await fs.mkdir(other, { recursive: true });
      await fs.writeFile(path.join(workspace, "reports/summary.txt"), "workspace");
      await fs.writeFile(path.join(other, "summary.txt"), "other");
      const bridge = createSandboxFsBridge({
        sandbox: mountedSandbox(workspace, {
          binds: [`${workspace}:/data:rw`, `${other}:/data/reports:rw`],
        }),
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths!({ filePath: "reports/summary.txt" }),
      ).resolves.toEqual(["/workspace/reports/summary.txt"]);
    });
  });

  it.runIf(process.platform !== "win32")(
    "resolves alternate mounted policy paths by backing identity",
    async () => {
      await withTempDir("openclaw-mounted-identity-", async (root) => {
        const workspace = path.join(root, "workspace");
        const bindAlias = path.join(root, "bind-alias");
        await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
        await fs.writeFile(path.join(workspace, "reports/summary.txt"), "ok");
        await fs.symlink(workspace, bindAlias);
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            {
              hostRoot: workspace,
              canonicalHostRoot: workspace,
              containerRoot: "/workspace",
              writable: true,
              source: "workspace",
            },
            {
              hostRoot: bindAlias,
              canonicalHostRoot: path.join(root, "bind-canonical-view"),
              containerRoot: "/data",
              writable: true,
              source: "bind",
            },
          ],
          runCommand: async (_script, options) => ({
            stdout: Buffer.from(`${options?.args?.[0] ?? ""}\n`),
          }),
        });
        const summaryPath = path.join(workspace, "reports/summary.txt");
        await expect(
          guard.resolveReadPolicyPaths({
            containerPath: "/workspace/reports/summary.txt",
            hostPath: summaryPath,
            relativePath: "reports/summary.txt",
            writable: true,
          }),
        ).resolves.toEqual(["/workspace/reports/summary.txt", "/data/reports/summary.txt"]);
        await expect(
          guard.resolveReadPolicyPaths({
            containerPath: "/workspace/reports/missing.txt",
            hostPath: path.join(workspace, "reports/missing.txt"),
            relativePath: "reports/missing.txt",
            writable: true,
          }),
        ).resolves.toEqual(["/workspace/reports/missing.txt", "/data/reports/missing.txt"]);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "returns policy paths for a missing mounted copy source",
    async () => {
      await withTempDir("openclaw-missing-copy-policy-", async (workspace) => {
        await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            {
              hostRoot: workspace,
              canonicalHostRoot: workspace,
              containerRoot: "/workspace",
              writable: true,
              source: "workspace",
            },
          ],
          runCommand: async (_script, options) => ({
            stdout: Buffer.from(`${options?.args?.[0] ?? ""}\n`),
          }),
        });
        for (const relativePath of ["reports/missing.txt", "reports/missing/leaf.txt"]) {
          await expect(
            guard.resolveReadPolicyPaths({
              containerPath: `/workspace/${relativePath}`,
              hostPath: path.join(workspace, relativePath),
              relativePath,
              writable: true,
            }),
          ).resolves.toEqual([`/workspace/${relativePath}`]);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not admit a shadowed mounted name for a missing source",
    async () => {
      await withTempDir("openclaw-shadowed-missing-", async (root) => {
        const workspace = path.join(root, "workspace");
        const bindAlias = path.join(root, "bind-alias");
        await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
        await fs.symlink(workspace, bindAlias);
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            {
              hostRoot: workspace,
              canonicalHostRoot: workspace,
              containerRoot: "/workspace",
              writable: true,
              source: "workspace",
            },
            {
              hostRoot: bindAlias,
              canonicalHostRoot: path.join(root, "bind-canonical-view"),
              containerRoot: "/data",
              writable: true,
              source: "bind",
            },
            {
              hostRoot: path.join(workspace, "reports"),
              canonicalHostRoot: path.join(workspace, "reports"),
              containerRoot: "/data/reports/missing.txt",
              writable: false,
              source: "bind",
            },
          ],
          runCommand: async (_script, options) => ({
            stdout: Buffer.from(`${options?.args?.[0] ?? ""}\n`),
          }),
        });
        const policyPaths = await guard.resolveReadPolicyPaths({
          containerPath: "/workspace/reports/missing.txt",
          hostPath: path.join(workspace, "reports/missing.txt"),
          relativePath: "reports/missing.txt",
          writable: true,
        });
        expect(policyPaths).toContain("/workspace/reports/missing.txt");
        expect(policyPaths).not.toContain("/data/reports/missing.txt");
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "ignores permission errors on unrelated mounted roots",
    async () => {
      await withTempDir("openclaw-mount-error-", async (root) => {
        const workspace = path.join(root, "workspace");
        const unrelated = path.join(root, "unrelated");
        await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
        await fs.writeFile(path.join(workspace, "reports/summary.txt"), "ok");
        await fs.mkdir(unrelated);
        const originalStat = fsSync.promises.stat.bind(fsSync.promises);
        const statSpy = vi.spyOn(fsSync.promises, "stat").mockImplementation((async (
          filePath: string | Buffer | URL,
          options?: unknown,
        ) => {
          if (filePath === unrelated) {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          }
          return originalStat(filePath as string, options as never);
        }) as typeof fsSync.promises.stat);
        try {
          const guard = new SandboxFsPathGuard({
            mountsByContainer: [
              {
                hostRoot: workspace,
                canonicalHostRoot: workspace,
                containerRoot: "/workspace",
                writable: true,
                source: "workspace",
              },
              {
                hostRoot: unrelated,
                canonicalHostRoot: unrelated,
                containerRoot: "/data",
                writable: false,
                source: "bind",
              },
            ],
            runCommand: async (_script, options) => ({
              stdout: Buffer.from(`${options?.args?.[0] ?? ""}\n`),
            }),
          });
          await expect(
            guard.resolveReadPolicyPaths({
              containerPath: "/workspace/reports/summary.txt",
              hostPath: path.join(workspace, "reports/summary.txt"),
              relativePath: "reports/summary.txt",
              writable: true,
            }),
          ).resolves.toEqual(["/workspace/reports/summary.txt"]);
        } finally {
          statSpy.mockRestore();
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "includes enclosing configured mount aliases for copied sources",
    async () => {
      await withTempDir("openclaw-enclosing-mount-", async (root) => {
        const workspace = path.join(root, "workspace");
        const reports = path.join(workspace, "reports");
        await fs.mkdir(reports, { recursive: true });
        await fs.writeFile(path.join(reports, "summary.txt"), "ok");
        const guard = new SandboxFsPathGuard({
          mountsByContainer: [
            {
              hostRoot: workspace,
              canonicalHostRoot: workspace,
              containerRoot: "/workspace",
              writable: true,
              source: "workspace",
            },
            {
              hostRoot: reports,
              canonicalHostRoot: reports,
              containerRoot: "/bind",
              writable: true,
              source: "bind",
            },
          ],
          runCommand: async (_script, options) => ({
            stdout: Buffer.from(`${options?.args?.[0] ?? ""}\n`),
          }),
        });
        await expect(
          guard.resolveReadPolicyPaths({
            containerPath: "/bind/summary.txt",
            hostPath: path.join(reports, "summary.txt"),
            relativePath: "summary.txt",
            writable: true,
          }),
        ).resolves.toEqual(
          expect.arrayContaining(["/bind/summary.txt", "/workspace/reports/summary.txt"]),
        );
      });
    },
  );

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
        await fs.symlink("hidden", path.join(workspaceDir, "alias"));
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
      await fs.symlink("cache/value", path.join(workspaceDir, "alias"));
      await fs.symlink("/outside/value", path.join(workspaceDir, "outside"));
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
