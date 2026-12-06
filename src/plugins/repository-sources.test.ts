import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import * as gitExec from "../infra/git-exec.js";
import { withTempHomeCore as withTempHome } from "../plugin-sdk/test-helpers/temp-home.js";
import {
  CommandProcessCleanupError,
  readCommandProcessFailure,
  TIMEOUT_EXIT_CODE,
} from "../process/exec-result.js";
import { materializeProjectClone, resolveProjectCloneBase } from "../projects/project-clone.js";
import { listProjectRegistry } from "../projects/project-registry.js";
import type { RepositorySourceGitRunner, RepositorySourceV1 } from "./repository-source-types.js";
import { createRepositorySourceFixture } from "./repository-source.test-support.js";
import { resolvePluginRepositorySource } from "./repository-sources.js";

const url = "https://git.example/team/project.git";
const error = { errorMessage: "Fixture Git failed" };

it("admits only the manifest-owned source and retires retained transport calls", async () => {
  const resolveBase = vi.fn(async () => ({ commit: "a".repeat(40), ref: "origin/main" }));
  const display = { identity: "team/subgroup/project", host: "git.example" };
  const transport: RepositorySourceV1 = {
    id: "remote",
    resolve: (candidate) => (candidate === url ? { url, name: "project", display } : undefined),
    async clone() {
      throw new Error("No checkout in selection test");
    },
    resolveBase,
  };
  const fixture = createRepositorySourceFixture(transport);
  fixture.api.registerRepositorySource({ ...transport, id: "undeclared" });
  expect(fixture.registry.repositorySources).toHaveLength(1);
  expect(fixture.registry.diagnostics).toContainEqual(
    expect.objectContaining({ message: expect.stringContaining("declared ID") }),
  );
  const source = resolvePluginRepositorySource(fixture.id, url, fixture.registry);
  expect(source.display).toEqual({ identity: "team/subgroup/project", host: "git.example" });
  display.identity = "team/renamed/project";
  expect(source.display?.identity).toBe("team/subgroup/project");
  const git = vi.fn(async () => "");
  await source.transport.resolveBase({ url }, git);
  expect(resolveBase).toHaveBeenCalledTimes(1);
  expect(() => resolvePluginRepositorySource("other/remote", url, fixture.registry)).toThrow(
    "unavailable",
  );
  expect(() =>
    resolvePluginRepositorySource(fixture.id, "file:///private", fixture.registry),
  ).toThrow("supported repository URL");
  await fixture.instance.dispose();
  expect(() => source.assertCurrent()).toThrow("reloaded or disabled");
  expect(() => source.transport.resolveBase({ url }, git)).toThrow("reloaded or disabled");
  expect(resolveBase).toHaveBeenCalledTimes(1);
});

it.each(["failure", "canceled", "canceled-after-promotion", "uncertain"] as const)(
  "recovers plugin clone %s without losing managed checkout custody",
  async (failure) => {
    const executeGit = vi.spyOn(gitExec, "executeGitCommand");
    onTestFinished(() => {
      executeGit.mockRestore();
    });
    await withTempHome(async (home) => {
      const git = promisify(execFile);
      const remote = path.join(home, "source");
      await fs.mkdir(remote);
      await git("git", ["init", "-b", "main", remote]);
      await git("git", [
        "-C",
        remote,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Fixture",
      ]);
      const commit = (await git("git", ["-C", remote, "rev-parse", "HEAD"])).stdout.trim();
      const clone = vi.fn(
        async ({ target }: { target: string }, run: RepositorySourceGitRunner) => {
          await run(["clone", "--no-local", remote, target], error);
        },
      );
      const controller = new AbortController();
      let failedTarget = "";
      let promotedTarget = "";
      if (failure === "canceled-after-promotion") {
        const rename = fs.rename;
        const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
          await rename(from, to);
          if (from === failedTarget && typeof to === "string") {
            promotedTarget = to;
            controller.abort(new Error("canceled after checkout promotion"));
          }
        });
        onTestFinished(() => {
          renameSpy.mockRestore();
        });
      }
      let retainedGit: RepositorySourceGitRunner | undefined;
      clone.mockImplementationOnce(async ({ target }, run) => {
        failedTarget = target;
        await run(["clone", "--no-local", remote, target], error);
        if (failure === "canceled-after-promotion") {
          return;
        }
        if (failure === "uncertain") {
          throw new CommandProcessCleanupError();
        }
        if (failure === "canceled") {
          controller.abort(new Error("clone setup failed"));
          await run(["rev-parse", "HEAD"], error);
        }
        throw new Error("clone setup failed");
      });
      const resolveBase = vi.fn(async (_input, run: RepositorySourceGitRunner) => {
        retainedGit = run;
        const resolved = await run(["rev-parse", "HEAD"], error);
        return { commit: resolved.trim(), ref: "origin/main" };
      });
      const fixture = createRepositorySourceFixture({
        id: "remote",
        resolve: (candidate) => (candidate === url ? { url, name: "project" } : undefined),
        clone,
        resolveBase,
      });
      const cfg = { agents: { entries: { main: { workspace: path.join(home, "workspace") } } } };
      await fixture.run(async () => {
        const source = resolvePluginRepositorySource(fixture.id, url);
        const options = { assertCurrent: source.assertCurrent };
        const materialize = (signal?: AbortSignal) =>
          materializeProjectClone({ cfg, gitUrl: url }, { ...options, signal }, source);
        await expect(materialize(controller.signal)).rejects.toThrow();
        expect(executeGit).toHaveBeenCalledWith(
          path.dirname(failedTarget),
          expect.arrayContaining(["clone"]),
          expect.objectContaining({ timeoutMs: 30 * 60_000, noOutputTimeoutMs: 2 * 60_000 }),
        );
        expect(
          await fs.stat(failedTarget).then(
            () => true,
            () => false,
          ),
        ).toBe(failure === "uncertain");
        expect(
          (await listProjectRegistry(cfg)).filter((project) => project.source === "cloned"),
        ).toEqual([]);
        if (failure === "canceled-after-promotion") {
          expect(controller.signal.aborted).toBe(true);
          expect(promotedTarget).not.toBe("");
          await expect(fs.lstat(promotedTarget)).rejects.toMatchObject({ code: "ENOENT" });
        }
        const project = await materialize();
        expect(project.repoRoot).toContain(path.join(home, ".openclaw", "projects"));
        expect(await listProjectRegistry(cfg)).toContainEqual(
          expect.objectContaining({ id: project.id, originUrl: url }),
        );
        expect((await materialize()).id).toBe(project.id);
        expect(clone).toHaveBeenCalledTimes(2);
        await expect(
          resolveProjectCloneBase(project, undefined, options, source.transport),
        ).resolves.toEqual({
          commit,
          ref: "origin/main",
        });
        expect(executeGit).toHaveBeenCalledWith(
          project.repoRoot,
          expect.arrayContaining(["rev-parse", "HEAD"]),
          expect.objectContaining({ timeoutMs: 10 * 60_000, noOutputTimeoutMs: undefined }),
        );
        await expect(retainedGit?.(["rev-parse", "HEAD"], error)).rejects.toThrow(
          "Git operation ended",
        );
        const otherSource = { ...source, id: source.id + "-other" };
        const other = await materializeProjectClone({ cfg, gitUrl: url }, options, otherSource);
        expect(other.repoRoot).not.toBe(project.repoRoot);
        expect((await materializeProjectClone({ cfg, gitUrl: url }, options, otherSource)).id).toBe(
          other.id,
        );
        expect((await materialize()).id).toBe(project.id);
        await fixture.instance.dispose();
        await expect(
          resolveProjectCloneBase(project, undefined, options, source.transport),
        ).rejects.toThrow("reloaded or disabled");
        expect(resolveBase).toHaveBeenCalledTimes(1);
      });
    });
  },
);

it.each([
  { termination: "timeout", code: TIMEOUT_EXIT_CODE, message: /Git operation timed out/ },
  {
    termination: "no-output-timeout",
    code: TIMEOUT_EXIT_CODE,
    message: /Git operation stalled without output/,
  },
  { termination: "exit", code: 1, message: /Fixture Git failed/ },
] as const)(
  "reports $termination from the host Git runner",
  async ({ termination, code, message }) => {
    const executeGit = vi.spyOn(gitExec, "executeGitCommand").mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      code,
      signal: null,
      killed: termination !== "exit",
      cleanup: termination === "exit" ? "normal" : "forced",
      termination,
      timeoutMs: 30 * 60_000,
    });
    onTestFinished(() => {
      executeGit.mockRestore();
    });
    await withTempHome(async (home) => {
      const fixture = createRepositorySourceFixture({
        id: "remote",
        resolve: (candidate) => (candidate === url ? { url, name: "project" } : undefined),
        async clone({ target }, git) {
          await git(["clone", url, target], error);
        },
        async resolveBase() {
          throw new Error("No base resolution in clone failure test");
        },
      });
      const cfg = { agents: { entries: { main: { workspace: path.join(home, "workspace") } } } };
      await fixture.run(async () => {
        const source = resolvePluginRepositorySource(fixture.id, url);
        const result = materializeProjectClone(
          { cfg, gitUrl: url },
          { assertCurrent: source.assertCurrent },
          source,
        );
        await expect(result).rejects.toThrow(message);
        const failure: unknown = await result.catch((cause: unknown) => cause);
        expect(readCommandProcessFailure(failure)).toMatchObject({ termination, code });
      });
    });
  },
);
