import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { createExecTool } from "../agents/bash-tools.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { prepareLocalWorkspaceCheckout } from "../gateway/worker-environments/local-workspace-checkout.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { installAgentGitShim } from "./agent-git-shim-install.js";
import { RESOLVE_AGENT_GIT } from "./agent-git-shim.js";
import {
  createSourceCliFixture,
  withSourceCliParent,
} from "./openclaw-cli-invocation.test-support.js";
import {
  clearGatewayAgentCliShim,
  mergeGatewayAgentCliPath,
  prepareGatewayAgentCliShim,
} from "./openclaw-cli-shim.js";

afterEach(clearGatewayAgentCliShim);

const nativeGitPath = () =>
  path.join(spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(), "git");

it.skipIf(process.platform === "win32")(
  "installs the host wrapper without running PATH or system utilities",
  () =>
    withTempDir("agent-git-install-", async (root) => {
      const hostile = path.join(root, "hostile");
      const native = path.join(root, "native");
      const marker = path.join(root, "hostile-ran");
      await fs.mkdir(hostile);
      await fs.mkdir(native);
      for (const tool of [
        "git",
        "mkdir",
        "mktemp",
        "sed",
        "tail",
        "cat",
        "chmod",
        "mv",
        "rm",
        "od",
      ]) {
        await fs.writeFile(
          path.join(hostile, tool),
          `#!/bin/sh\nprintf x >> ${quoteCliArg(marker)}\nexit 99\n`,
          { mode: 0o755 },
        );
      }
      await fs.symlink(nativeGitPath(), path.join(native, "git"));
      const agent = path.join(root, "agent");
      await installAgentGitShim(agent, `${hostile}:${native}`);
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      const result = spawnSync(path.join(agent, "git"), ["--version"], {
        env: { PATH: agent },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^git version /);
      expect((await fs.stat(agent)).mode & 0o777).toBe(0o755);
      expect(await fs.readFile(path.join(agent, "container", "git"), "utf8")).toBe(
        "#!/bin/sh\n. /tmp/openclaw-agent-git/git\n",
      );
    }),
);

it.skipIf(process.platform === "win32")("selects the same native Git as the shell resolver", () =>
  withTempDir("agent-git-resolve-", async (root) => {
    const dir = async (name: string) => {
      const entry = path.join(root, name);
      await fs.mkdir(entry);
      return entry;
    };
    const wrapperBin = await dir("wrapper bin");
    const script = await dir("script");
    const linkedScript = await dir("linked-script");
    const unexecutable = await dir("unexecutable");
    const short = await dir("short");
    const native = await dir("native '$` bin");
    await fs.copyFile(nativeGitPath(), path.join(wrapperBin, "git"));
    await fs.writeFile(path.join(script, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await fs.symlink(path.join(script, "git"), path.join(linkedScript, "git"));
    await fs.copyFile(nativeGitPath(), path.join(unexecutable, "git"));
    await fs.chmod(path.join(unexecutable, "git"), 0o644);
    await fs.writeFile(path.join(short, "git"), "\x7fE", { mode: 0o755 });
    await fs.symlink(nativeGitPath(), path.join(native, "git"));
    const searchPath = [
      path.join(root, "missing"),
      wrapperBin,
      script,
      linkedScript,
      unexecutable,
      short,
      native,
    ].join(":");
    const shell = spawnSync(
      "/bin/sh",
      ["-c", `wrapper_bin=${quoteCliArg(wrapperBin)}\n${RESOLVE_AGENT_GIT}`],
      { env: { PATH: searchPath }, encoding: "utf8" },
    );
    expect(shell.status, shell.stderr).toBe(0);
    expect(shell.stdout).toBe(`${native}/git\n`);
    await installAgentGitShim(wrapperBin, searchPath);
    const wrapper = await fs.readFile(path.join(wrapperBin, "git"), "utf8");
    expect(wrapper.split("\n")[1]).toBe(`git="${native.replace(/[\\$`"]/g, "\\$&")}/git"`);
  }),
);

async function createGitExecTool(root: string, cwd: string) {
  const fixture = await createSourceCliFixture(root);
  await withEnvAsync({ OPENCLAW_STATE_DIR: path.join(root, "state") }, () =>
    withSourceCliParent(fixture, prepareGatewayAgentCliShim),
  );
  return createExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    cwd,
    pathPrepend: mergeGatewayAgentCliPath(),
    notifyOnExit: false,
    allowBackground: false,
  });
}

it.skipIf(process.platform === "win32")(
  "imports bundles into shared partial clones without adding promisor remotes",
  () =>
    withTempDir("agent-git-bundle-", async (root) => {
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
        ),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_ALLOW_PROTOCOL: "file",
      };
      const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      const origin = path.join(root, "origin");
      const shared = path.join(root, "shared");
      const linked = path.join(root, "linked");
      git(root, "init", "-b", "main", origin);
      git(origin, "config", "uploadpack.allowFilter", "true");
      git(origin, "commit", "--allow-empty", "-m", "base");
      git(root, "clone", "--filter=blob:none", pathToFileURL(origin).href, shared);
      git(shared, "worktree", "add", "--detach", linked);
      git(shared, "remote", "add", "unused", "../unavailable");
      const promisors = () =>
        git(shared, "config", "--local", "--get-regexp", "^remote\\..*\\.promisor$");
      expect(promisors()).toBe("remote.origin.promisor true");
      await installAgentGitShim(root, process.env.PATH ?? "");
      const fetch = (...args: string[]) =>
        spawnSync(path.join(root, "git"), ["-C", linked, "fetch", ...args], {
          cwd: root,
          env,
          encoding: "utf8",
        });
      for (const [index, { options, relative, separator }] of [
        { options: [], relative: true, separator: ["--"] },
        { options: ["--filter=blob:none"], relative: true, separator: ["--"] },
        {
          options: ["-vj", "1", "--filter=blob:none"],
          relative: true,
          separator: ["--end-of-options"],
        },
        { options: ["--filter", "blob:none"], relative: false, separator: [] },
      ].entries()) {
        const contents = `bundle payload ${index}\n`;
        const bundle = separator.includes("--end-of-options")
          ? "-import.bundle"
          : `../import ${index}.bundle`;
        const absolute = path.resolve(linked, bundle);
        await fs.writeFile(path.join(origin, "file.txt"), contents);
        git(origin, "add", "file.txt");
        git(origin, "commit", "-m", `bundle ${index}`);
        git(origin, "bundle", "create", absolute, "main", "HEAD");
        const result = fetch(...options, ...separator, relative ? bundle : absolute, "main");
        expect(result.status, result.stderr).toBe(0);
        expect(git(linked, "rev-parse", "FETCH_HEAD")).toBe(git(origin, "rev-parse", "main"));
        expect(git(linked, "-c", "protocol.allow=never", "show", "FETCH_HEAD:file.txt")).toBe(
          contents.trim(),
        );
        expect(promisors()).toBe("remote.origin.promisor true");
        expect(
          git(shared, "config", "--local", "--get-regexp", "^remote\\..*\\.partialclonefilter$"),
        ).toBe("remote.origin.partialclonefilter blob:none");
      }
      git(shared, "remote", "remove", "unused");
      git(shared, "remote", "add", "bundle", path.join(root, "import 3.bundle"));
      git(linked, "switch", "-c", "bundle-import");
      git(linked, "config", "branch.bundle-import.remote", "bundle");
      const multiple = fetch("--all", "--filter=blob:none");
      expect(multiple.status).not.toBe(0);
      expect(multiple.stderr).toContain("--filter can only be used");
      git(linked, "config", "fetch.all", "true");
      const gitVersion = /^git version (\d+)\.(\d+)/.exec(git(root, "version"));
      const major = Number(gitVersion?.[1]);
      const minor = Number(gitVersion?.[2]);
      const respectsFetchAll = major > 2 || (major === 2 && minor >= 44);
      for (const options of [["--no-all"], ["--all"], ...(respectsFetchAll ? [[]] : [])]) {
        if (!options.includes("--no-all")) {
          git(linked, "config", "remote.origin.skipFetchAll", "true");
        }
        const implicit = fetch(...options, "--filter=blob:none");
        expect(implicit.status, implicit.stderr).toBe(0);
        expect(git(linked, "rev-parse", "refs/remotes/bundle/main")).toBe(
          git(origin, "rev-parse", "main"),
        );
        expect(promisors()).toBe("remote.origin.promisor true");
      }
      git(linked, "config", "branch.bundle-import.remote", "../import 3.bundle");
      const literalDefault = fetch("--no-all", "--filter=blob:none");
      expect(literalDefault.status, literalDefault.stderr).toBe(0);
      expect(git(linked, "rev-parse", "FETCH_HEAD")).toBe(git(origin, "rev-parse", "main"));
      expect(promisors()).toBe("remote.origin.promisor true");
      await fs.symlink(origin, path.join(linked, "-peer"), "dir");
      const dashRepo = fetch("--end-of-options", "-peer", "main");
      expect(dashRepo.status, dashRepo.stderr).toBe(2);
      expect(dashRepo.stderr).toContain("./");
      expect(promisors()).toBe("remote.origin.promisor true");
    }),
);

it.skipIf(process.platform === "win32")(
  "negotiates missing revision roots before shared-clone content commands",
  () =>
    withTempDir("agent-git-commits-", async (root) => {
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
        ),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_ALLOW_PROTOCOL: "file",
      };
      const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      const origin = path.join(root, "origin");
      const seed = path.join(root, "seed");
      const originUrl = pathToFileURL(origin).href;
      git(root, "init", "--initial-branch=main", origin);
      git(origin, "config", "uploadpack.allowFilter", "true");
      await fs.writeFile(path.join(origin, "file.txt"), "base content\n");
      await fs.writeFile(path.join(origin, "space name.txt"), "base content\n");
      git(origin, "add", ".");
      git(origin, "commit", "-m", "base");
      for (let index = 0; index < 12; index++) {
        git(origin, "commit", "--allow-empty", "-m", `history ${index}`);
      }
      const base = git(origin, "rev-parse", "HEAD");
      git(root, "clone", "--depth=1", "--filter=blob:none", "--no-checkout", originUrl, seed);
      git(seed, "fetch", "--unshallow", "origin");
      expect(git(seed, "rev-parse", "--is-shallow-repository")).toBe("false");
      await fs.writeFile(path.join(origin, "file.txt"), "remote content\n");
      await fs.writeFile(path.join(origin, "space name.txt"), "remote content\n");
      git(origin, "commit", "-am", "remote change");
      const missing = git(origin, "rev-parse", "HEAD");
      const blob = git(origin, "rev-parse", "HEAD:file.txt");
      const tree = git(origin, "rev-parse", "HEAD^{tree}");
      const tool = await createGitExecTool(root, root);
      const shim = path.join(root, "git");
      await installAgentGitShim(root, process.env.PATH ?? "");
      const packedObjects = (cwd: string) =>
        Number(git(cwd, "count-objects", "-v").match(/in-pack: (\d+)/)?.[1]);
      const pythonCommands: [string, string, ...string[]][] = [
        ["show", `${missing}:file.txt`],
        ["cat-file", "-p", `${missing}:file.txt`],
        ["rev-parse", `${missing}:file.txt`],
        ["rev-parse", `${missing}:space name.txt`],
        ["rev-parse", `${missing}^{tree}`],
        ["rev-parse", "--default", `${"0".repeat(40)}^{tree}`, `${missing}:file.txt`],
      ];
      const cases: [string, string, ...string[]][] = [
        ...pythonCommands,
        ["rev-parse", `${base}...${missing}`],
        ["rev-parse", `${"0".repeat(40)}..${missing}^{tree}`],
        ["rev-parse", "--revs-only", `${missing}:absent.txt`, `${"0".repeat(40)}^{tree}`],
        ["show", "--cc", `${missing}:file.txt`],
        ["rev-list", "--header", missing, "--max-count=1"],
        ["show", "-U", missing],
        ["show", "-m", `${missing}:file.txt`],
        ["show", "--pretty", `${missing}:file.txt`],
        ["diff", `${base}..${missing}`, "--", "file.txt"],
        ["diff", `${base}...${missing}`, "--", "file.txt"],
        ["diff", "-b", missing, base],
        ["log", "-1", "--format=%H", `${missing}~1`],
        ["blame", "-n", missing, "--", "file.txt"],
        ["ls-tree", "--name-only", missing],
        ["format-patch", "-1", "--stdout", missing],
        ["cat-file", "-p", missing],
        ["restore", `--source=${missing}`, "--", "file.txt"],
        ["restore", "-W", "-S", `--source=${missing}`, "--", "file.txt"],
        ["restore", "--source", missing, "--", "file.txt"],
        ["checkout", "--detach", missing],
        ["cherry-pick", "--no-commit", "-s", missing],
        ["cherry-pick", "-S", missing, "--no-gpg-sign", "--no-commit"],
        ["merge-base", base, missing],
        ["show", "refs/heads/remote-tip:file.txt"],
      ];
      for (const [index, args] of cases.entries()) {
        const clone = path.join(root, `clone-${index}`);
        const linked = path.join(root, `linked ${index}`);
        await fs.cp(seed, clone, { recursive: true });
        git(clone, "worktree", "add", "--detach", linked);
        if (args.includes("refs/heads/remote-tip:file.txt")) {
          await fs.writeFile(path.join(clone, ".git/refs/heads/remote-tip"), `${missing}\n`);
        }
        git(clone, "config", "protocol.file.allow", "never");
        const before = packedObjects(clone);
        const packet = path.join(root, `packet-${index}`);
        let result;
        if (pythonCommands.includes(args)) {
          const execution = await withEnvAsync({ GIT_ALLOW_PROTOCOL: undefined }, () =>
            tool.execute("python-git", {
              command: `GIT_TRACE_PACKET=${quoteCliArg(packet)} python3 - <<'PY'
import subprocess
subprocess.run(${JSON.stringify(["git", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", ...args])}, check=True)
PY`,
              workdir: clone,
              yieldMs: 120_000,
            }),
          );
          const details = execution.details;
          if (details.status !== "completed" && details.status !== "failed") {
            throw new Error(`Expected a settled Python command, got ${details.status}`);
          }
          result = {
            status: details.exitCode,
            stdout: details.aggregated,
            stderr: details.aggregated,
          };
        } else {
          result = spawnSync(
            shim,
            ["-C", root, "-C", path.basename(linked), "-c", "protocol.file.allow=always", ...args],
            {
              env: { ...env, GIT_ALLOW_PROTOCOL: undefined, GIT_TRACE_PACKET: packet },
              encoding: "utf8",
            },
          );
        }
        expect(result.status, `${args.join(" ")}\n${result.stderr}`).toBe(0);
        expect.soft(packedObjects(clone) - before, args.join(" ")).toBeLessThanOrEqual(4);
        expect.soft(await fs.readFile(packet, "utf8"), args.join(" ")).toMatch(/fetch> have /);
        if (["show", "diff", "blame", "format-patch"].includes(args[0])) {
          expect(result.stdout).toContain("remote content");
        } else if (args[1] === `${base}...${missing}`) {
          expect(result.stdout.trim()).toBe(`${missing}\n${base}\n^${base}`);
        } else if (args[1] === `${"0".repeat(40)}..${missing}^{tree}`) {
          expect(result.stdout.trim()).toBe(`${tree}\n^${"0".repeat(40)}`);
        } else if (args.includes(`${missing}:absent.txt`)) {
          expect(result.stdout.trim()).toBe("");
        } else if (args[0] === "rev-parse") {
          expect(result.stdout.trim()).toBe(args.includes(`${missing}^{tree}`) ? tree : blob);
        } else if (args[0] === "cat-file" && args.includes(`${missing}:file.txt`)) {
          expect(result.stdout).toContain("remote content");
        } else if (["restore", "checkout", "cherry-pick"].includes(args[0])) {
          expect(await fs.readFile(path.join(linked, "file.txt"), "utf8")).toBe("remote content\n");
        } else if (args[0] === "ls-tree") {
          expect(result.stdout.trim()).toBe("file.txt\nspace name.txt");
        } else if (["log", "merge-base"].includes(args[0])) {
          expect(result.stdout.trim()).toBe(base);
        } else {
          expect(result.stdout).toContain("remote change");
        }
      }
      const linked = path.join(root, "negative");
      git(seed, "worktree", "add", "--detach", linked);
      const packet = path.join(root, "negative.packet");
      const invoke = (...args: string[]) =>
        spawnSync(shim, ["-C", linked, ...args], {
          env: { ...env, GIT_TRACE_PACKET: packet },
          encoding: "utf8",
        });
      await fs.writeFile(path.join(linked, missing), "literal filename\n");
      const unusedDefault = invoke("rev-parse", "--default", `${"0".repeat(40)}^{tree}`, "HEAD");
      expect(unusedDefault.status, unusedDefault.stderr).toBe(0);
      expect(unusedDefault.stdout.trim()).toBe(base);
      for (const args of [
        ["rev-parse", missing],
        ["rev-parse", "--revs-only", "HEAD", "file.txt", `${"0".repeat(40)}^{tree}`],
        ["rev-parse", "--revs-only", "HEAD^{commit}", "file.txt", `${"0".repeat(40)}^{tree}`],
        ["rev-parse", "--revs-only", "HEAD", "", `${"0".repeat(40)}^{tree}`],
        ["rev-parse", "--revs-only", "HEAD:absent.txt", `${"0".repeat(40)}^{tree}`],
        ["rev-parse", "--revs-only", "HEAD", "file\nname", `${"0".repeat(40)}^{tree}`],
        ["rev-parse", `${"0".repeat(40)}..HEAD`],
        ["rev-parse", `${"0".repeat(40)}..HEAD^{tree}`],
        ["rev-parse", `^${"0".repeat(40)}`],
        ["rev-parse", "--git-path", `${missing}:cache`],
        ["rev-parse", "--sq-quote", `${missing}:file.txt`],
        ["diff", "--no-index", missing, missing],
        ["log", "-1", `--format=format:${missing}`, "HEAD"],
        ["log", "-1", "--grep", missing, "HEAD"],
        ["log", "--find-object", "a".repeat(40), "HEAD"],
        ["diff", "--", missing],
      ]) {
        const result = invoke(...args);
        expect(result.status, `${args.join(" ")}\n${result.stderr}`).toBe(0);
      }
      expect(invoke("--no-lazy-fetch", "show", `${missing}:file.txt`).status).not.toBe(0);
      expect(invoke("show", "unresolvable-name:file.txt").status).not.toBe(0);
      await expect(fs.stat(packet)).rejects.toMatchObject({ code: "ENOENT" });
      expect(invoke("cat-file", "-p", blob).stdout).toBe("remote content\n");
      await fs.writeFile(packet, "");
      expect(invoke("cat-file", "-p", blob).stdout).toBe("remote content\n");
      expect(invoke("cat-file", "-p", `${base}^{tree}`).status).toBe(0);
      expect(await fs.readFile(packet, "utf8")).toBe("");
      const rejected = invoke("show", `${"a".repeat(40)}:file.txt`);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain("OpenClaw:");
      expect((await fs.readFile(packet, "utf8")).match(/fetch> want /g)).toHaveLength(1);
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps probes local, bounds projection fetches, and preserves shared worktree history",
  () =>
    withTempDir("agent-git-probes-", async (root) => {
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
        ),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_ALLOW_PROTOCOL: "file",
      };
      const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      const origin = path.join(root, "origin");
      const clone = path.join(root, "partial");
      git(root, "init", "--initial-branch=main", origin);
      git(origin, "config", "uploadpack.allowFilter", "true");
      await fs.writeFile(path.join(origin, "file.txt"), "old content\n");
      git(origin, "add", ".");
      git(origin, "commit", "-m", "old");
      const old = git(origin, "rev-parse", "HEAD");
      await fs.writeFile(path.join(origin, "file.txt"), "new content\n");
      git(origin, "commit", "-am", "new");
      git(root, "clone", "--filter=blob:none", "--no-checkout", pathToFileURL(origin).href, clone);
      git(origin, "commit", "--allow-empty", "-m", "remote only");
      const missing = git(origin, "rev-parse", "HEAD");
      const tool = await createGitExecTool(root, clone);
      const trace = path.join(root, "probe.trace");
      const command = async (args: string[], workdir = clone) => {
        const result = await withEnvAsync({ GIT_ALLOW_PROTOCOL: undefined }, () =>
          tool.execute("git-probe", {
            command: `GIT_TRACE=${quoteCliArg(trace)} git -c protocol.allow=never -c protocol.file.allow=always ${args.map(quoteCliArg).join(" ")}`,
            workdir,
            yieldMs: 120_000,
          }),
        );
        const details = result.details;
        if (details.status !== "completed" && details.status !== "failed") {
          throw new Error(`Expected a settled Git command, got ${details.status}`);
        }
        return details;
      };
      const config = await fs.readFile(path.join(clone, ".git/config"), "utf8");
      const packs = await fs.readdir(path.join(clone, ".git/objects/pack"));
      for (const args of [
        ["cat-file", "-t", missing],
        ["--no-pager", "-C", clone, "cat-file", "-e", missing],
        ["rev-parse", "--verify", "--quiet", `${missing}^{commit}`],
        ["merge-base", "--is-ancestor", missing, "HEAD"],
      ]) {
        const result = await command(args);
        expect(result.exitCode).not.toBe(0);
        expect(result.aggregated).toContain("--negotiation-tip=origin/main");
      }
      expect(await fs.readdir(path.join(clone, ".git/objects/pack"))).toEqual(packs);
      expect(await fs.readFile(trace, "utf8")).not.toContain("fetch origin");
      expect((await command(["cat-file", "-t", "HEAD"])).aggregated).toBe("commit\n");
      const negative = await command(["merge-base", "--is-ancestor", "HEAD", old]);
      expect(negative.exitCode).toBe(1);
      expect(negative.aggregated).not.toContain("OpenClaw:");
      for (const [index, args] of [
        ["show", `${old}:file.txt`],
        ["log", "-p", "-1", "HEAD~1"],
        ["blame", "HEAD", "--", "file.txt"],
        ["diff", old, "HEAD", "--", "file.txt"],
      ].entries()) {
        const history = path.join(root, `history-${index}`);
        git(
          root,
          "clone",
          "--filter=blob:none",
          "--no-checkout",
          pathToFileURL(origin).href,
          history,
        );
        expect((await command(args, history)).exitCode).toBe(0);
      }
      expect(
        (await command(["fetch", "origin", missing, "--negotiation-tip=origin/main"])).exitCode,
      ).toBe(0);
      expect((await command(["cat-file", "-t", missing])).aggregated).toBe("commit\n");
      expect(await fs.readFile(path.join(clone, ".git/config"), "utf8")).toBe(config);
      const fork = path.join(root, "fork");
      const projection = path.join(root, "projection");
      const forkUrl = "https://github.com/fixture/contributor.git";
      for (let index = 0; index < 80; index++) {
        git(origin, "commit", "--allow-empty", "-m", `old history ${index}`);
      }
      git(root, "clone", origin, fork);
      git(origin, "commit", "--allow-empty", "-m", "base advanced past fork point");
      const projectionBase = git(origin, "rev-parse", "HEAD");
      git(fork, "checkout", "-b", "contributor-pr");
      git(fork, "config", "uploadpack.allowFilter", "true");
      git(origin, "config", "remote.origin.url", "https://github.com/fixture/base.git");
      await prepareLocalWorkspaceCheckout({
        source: origin,
        destination: projection,
        temporaryRoot: root,
        baseCommit: projectionBase,
        branch: "projection",
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });
      for (const url of [
        "https://github.com/fixture/base",
        "https://github.com/fixture/base.git",
      ]) {
        git(projection, "config", "--add", `url.${pathToFileURL(origin).href}.insteadOf`, url);
      }
      for (const content of ["obsolete fork content", "current fork content"]) {
        await fs.writeFile(path.join(fork, "fork.txt"), content);
        git(fork, "add", ".");
        git(fork, "commit", "-m", content);
      }
      const objects = () =>
        git(projection, "cat-file", "--batch-all-objects", "--batch-check=%(objecttype)").split(
          "\n",
        );
      const blobs = objects().filter((type) => type === "blob").length;
      git(projection, "config", `url.${pathToFileURL(fork).href}.insteadOf`, forkUrl);
      git(projection, "config", "remote.origin.url", forkUrl);
      expect((await command(["fetch", "--prune"], projection)).exitCode).toBe(0);
      expect(objects().filter((type) => type === "commit").length).toBeLessThanOrEqual(65);
      expect(objects().filter((type) => type === "blob")).toHaveLength(blobs);
      git(projection, "config", "remote.origin.url", "https://github.com/fixture/base.git");
      for (const url of [
        forkUrl,
        "git@github.com:fixture/contributor.git",
        "ssh://git@github.com/fixture/contributor.git",
      ]) {
        if (url !== forkUrl) {
          git(projection, "config", "--add", `url.${pathToFileURL(fork).href}.insteadOf`, url);
        }
        expect(
          (
            await command(
              [
                "-C",
                projection,
                "fetch",
                "--filter=blob:none",
                "--refetch",
                "--",
                url,
                "contributor-pr",
              ],
              root,
            )
          ).exitCode,
        ).toBe(0);
        expect(objects().filter((type) => type === "blob")).toHaveLength(blobs);
        expect(objects().filter((type) => type === "commit").length).toBeLessThanOrEqual(65);
        expect(git(projection, "log", "-2", "--format=%s", `${projectionBase}..FETCH_HEAD`)).toBe(
          "current fork content\nobsolete fork content",
        );
        expect(git(projection, "config", "--get", `remote.${url}.promisor`)).toBe("true");
      }
      const forkHead = git(projection, "rev-parse", "FETCH_HEAD");
      expect((await command(["fetch", "origin", "main"], projection)).exitCode).toBe(0);
      expect(git(projection, "log", "--format=%s", `${projectionBase}..${forkHead}`)).toBe(
        "current fork content\nobsolete fork content",
      );
      expect((await command(["diff", projectionBase, forkHead], projection)).aggregated).toContain(
        "current fork content",
      );
      expect((await command(["checkout", "--detach", forkHead], projection)).exitCode).toBe(0);
      expect(await fs.readFile(path.join(projection, "fork.txt"), "utf8")).toBe(
        "current fork content",
      );
      expect(objects().filter((type) => type === "blob")).toHaveLength(blobs + 1);
      expect(
        (
          await command(
            ["fetch", "--refetch", "--no-filter", "--depth=128", forkUrl, "contributor-pr"],
            projection,
          )
        ).exitCode,
      ).toBe(0);
      expect(objects().filter((type) => type === "blob").length).toBeGreaterThan(blobs + 1);
      expect(Number(git(projection, "rev-list", "--count", "FETCH_HEAD"))).toBeGreaterThan(64);
      git(fork, "config", `url.${pathToFileURL(fork).href}.insteadOf`, forkUrl);
      expect((await command(["fetch", forkUrl, "contributor-pr"], fork)).exitCode).toBe(0);
      expect(git(fork, "config", "--local", "--list")).not.toContain("promisor");
      git(origin, "tag", "cutoff", old);
      const shared = path.join(root, "shared base");
      const linked = path.join(root, "linked worktree");
      git(root, "clone", "--filter=blob:none", "--depth=1", pathToFileURL(origin).href, shared);
      git(shared, "worktree", "add", "--detach", linked);
      const shallow = path.join(shared, ".git/shallow");
      const boundary = await fs.readFile(shallow, "utf8");
      const sharedPacks = await fs.readdir(path.join(shared, ".git/objects/pack"));
      const uploadPack = path.join(git(root, "--exec-path"), "git-upload-pack");
      git(fork, "fetch", "origin", "main");
      const pullHead = git(
        fork,
        "commit-tree",
        `${forkHead}^{tree}`,
        "-p",
        projectionBase,
        "-m",
        "pull",
      );
      git(fork, "branch", "pull-tip", pullHead);
      const fetchHelp = spawnSync("git", ["fetch", "-h"], { env, encoding: "utf8" }).stdout;
      const negotiationArgs = ["negotiation-restrict", "negotiation-include"]
        .filter((option) => fetchHelp.includes(`--[no-]${option}`))
        .map((option) => [`--${option}`, "HEAD", "peer", "contributor-pr"]);
      for (const [index, args] of [
        [pathToFileURL(fork).href, "contributor-pr"],
        ["peer", "contributor-pr"],
        ["--recurse-submodules", "peer", "contributor-pr"],
        ...negotiationArgs,
        ["--all"],
        ["--multiple", "origin", "peer"],
        ["-vm", "origin", "peer"],
        ["both"],
        [],
        ["peer-local", "contributor-pr"],
        ["--all", "--upload-pack", uploadPack],
        ["pull", "--ff-only", pathToFileURL(fork).href, "pull-tip"],
        ["pull", "--ff-only", "peer", "pull-tip"],
        ["pull", "--ff-only", "-vs", "ort", "peer", "pull-tip"],
      ].entries()) {
        const base = path.join(root, `shared-fetch-${index}`);
        await fs.cp(shared, base, { recursive: true });
        await fs.symlink(fork, path.join(base, "peer-local"), "dir");
        const peerUrl =
          args[0] === "peer" || args[0] === "peer-local" ? "peer-local" : pathToFileURL(fork).href;
        git(base, "remote", "add", "peer", peerUrl);
        const reader = path.join(root, `shared-reader-${index}`);
        git(base, "worktree", "add", "--detach", reader);
        git(base, "config", "remotes.both", "origin peer");
        if (args.length === 0) {
          git(base, "config", "fetch.all", "true");
        }
        git(base, "config", "fetch.unpackLimit", "1");
        const packDir = path.join(base, ".git/objects/pack");
        const before = await fs.readdir(packDir);
        const blobCount = () =>
          git(base, "cat-file", "--batch-all-objects", "--batch-check=%(objecttype)")
            .split("\n")
            .filter((type) => type === "blob").length;
        const beforeBlobs = blobCount();
        const pulling = args[0] === "pull";
        const fetched = await command(pulling ? args : ["fetch", ...args], base);
        expect(fetched.exitCode, fetched.aggregated).toBe(0);
        const after = await fs.readdir(packDir);
        const added = after.filter((name) => name.endsWith(".pack") && !before.includes(name));
        expect(added.length, args.join(" ")).toBeGreaterThan(0);
        for (const pack of added) {
          expect(after, args.join(" ")).toContain(pack.replace(/\.pack$/, ".promisor"));
        }
        expect(blobCount(), args.join(" ")).toBe(beforeBlobs + (pulling ? 1 : 0));
        expect(await fs.readFile(path.join(base, ".git/shallow"), "utf8")).toBe(boundary);
        const hydrated = await command(
          ["show", `${pulling ? pullHead : forkHead}:fork.txt`],
          reader,
        );
        expect(hydrated.exitCode, hydrated.aggregated).toBe(0);
        expect(hydrated.aggregated).toContain("current fork content");
        if (pulling) {
          expect(await fs.readFile(path.join(base, "fork.txt"), "utf8")).toBe(
            "current fork content",
          );
        }
        if (index === 0) {
          const rejected = await command(["fetch", "--no-filter", "peer", "contributor-pr"], base);
          expect(rejected.exitCode, rejected.aggregated).toBe(2);
          expect(rejected.aggregated).toContain("OpenClaw:");
        }
      }
      const shallowFlags = [
        ["--depth=2"],
        ["--deepen", "2"],
        ["--shallow-since=2000-01-01"],
        ["--shallow-exclude=cutoff"],
        ["--unshallow"],
        ["--update-shallow"],
      ];
      await fs.writeFile(trace, "");
      for (const verb of ["fetch", "pull"]) {
        for (const flags of shallowFlags) {
          const result = await command([
            "-C",
            root,
            "-C",
            "linked worktree",
            verb,
            ...(verb === "fetch" ? ["--filter=blob:none"] : []),
            ...flags,
            "origin",
            "main",
          ]);
          expect(await fs.readFile(shallow, "utf8")).toBe(boundary);
          expect(result.exitCode).toBe(2);
          expect(result.aggregated).toContain("gh api repos/<owner>/<repo>/commits/<sha>");
          expect(result.aggregated).toContain("compare/<base>...<head>");
        }
      }
      for (const args of [
        ["--end-of-options", "origin", "--depth=2", "main"],
        ["-Salias", "--depth=2", "origin", "main"],
        ["-vj", "--depth=2", "--jobs=2", "origin", "main"],
        ["-rmerges", "--depth=2", "origin", "main"],
      ]) {
        const pull = await command(["pull", ...args], linked);
        expect(pull.exitCode, pull.aggregated).toBe(2);
        expect(pull.aggregated).toContain("shallow-changing fetch/pull");
      }
      git(shared, "config", `url.${pathToFileURL(fork).href}.insteadOf`, forkUrl);
      expect(
        (await command(["fetch", "--depth=1", forkUrl, "contributor-pr"], linked)).exitCode,
      ).toBe(2);
      expect(
        (await command([`--git-dir=${shared}/.git`, "fetch", "--depth", "2", "origin", "main"]))
          .exitCode,
      ).toBe(2);
      expect(await fs.readFile(shallow, "utf8")).toBe(boundary);
      expect(await fs.readdir(path.join(shared, ".git/objects/pack"))).toEqual(sharedPacks);
      expect(await fs.readFile(trace, "utf8")).not.toContain("upload-pack");
      expect((await command(["fetch", forkUrl, "contributor-pr"], linked)).exitCode).toBe(0);
      expect(await fs.readFile(shallow, "utf8")).toBe(boundary);
      expect(Number(git(linked, "rev-list", "--count", "FETCH_HEAD"))).toBeGreaterThan(64);
      git(origin, "commit", "--allow-empty", "-m", "next tip");
      const next = git(origin, "rev-parse", "HEAD");
      expect((await command(["fetch", "origin", "main"], linked)).exitCode).toBe(0);
      expect(git(linked, "rev-parse", "origin/main")).toBe(next);
      expect(git(linked, "rev-list", "--count", "origin/main")).toBe("2");
      expect(await fs.readFile(shallow, "utf8")).toBe(boundary);
      git(shared, "fetch", "--unshallow", "origin", "main");
      expect((await command(["log", "--format=%H", "origin/main"], linked)).aggregated).toContain(
        old,
      );
      expect((await command(["fetch", "--depth=1", "origin", "main"], linked)).exitCode).toBe(2);
      expect((await command(["pull", "--deepen=2", "origin", "main"], shared)).exitCode).toBe(2);
      await expect(fs.stat(shallow)).rejects.toMatchObject({ code: "ENOENT" });
      for (const [index, flags] of shallowFlags.entries()) {
        const standalone = path.join(root, `standalone-${index}`);
        git(
          root,
          "clone",
          "--filter=blob:none",
          "--depth=1",
          pathToFileURL(origin).href,
          standalone,
        );
        const result = await command(
          [index % 2 ? "pull" : "fetch", "--ff-only", ...flags, "origin", "main"].filter(
            (arg) => index % 2 || arg !== "--ff-only",
          ),
          standalone,
        );
        expect(result.exitCode, result.aggregated).toBe(0);
        expect(result.aggregated).not.toContain("OpenClaw:");
        expect(git(standalone, "rev-list", "--count", "HEAD")).toBe(
          ["2", "3", "85", "84", "85", "1"][index],
        );
      }
    }),
);
