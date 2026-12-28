import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { installAgentGitShim } from "./agent-git-shim-install.js";

async function withHistoryFixture(
  run: (fixture: Awaited<ReturnType<typeof historyFixture>>) => Promise<void>,
) {
  await withTempDir("agent-git-blobs-", async (root) => run(await historyFixture(root)));
}

async function historyFixture(
  root: string,
  versions = 12,
  append = true,
  options: { rename?: boolean; unchangedRange?: boolean; merge?: boolean } = {},
) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gc.auto",
    GIT_CONFIG_VALUE_0: "0",
    GIT_CONFIG_KEY_1: "maintenance.auto",
    GIT_CONFIG_VALUE_1: "false",
  };
  const git = (cwd: string, args: string[], input?: string) => {
    const result = spawnSync("git", ["-C", cwd, ...args], { env, input, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const origin = path.join(root, "origin");
  const seed = path.join(root, "seed");
  let file = "folder/history file.txt";
  const shim = path.join(root, "git");
  await installAgentGitShim(root, process.env.PATH ?? "");
  git(root, ["init", "--initial-branch=main", origin]);
  git(origin, ["config", "uploadpack.allowFilter", "true"]);
  let input = "";
  if (options.rename) {
    const old = "folder/second renamed.txt";
    input += `commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1699999998 +0000\ndata 7\nhistory\nM 100644 inline ${old}\ndata 9\nold file\n\ncommit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1699999999 +0000\ndata 7\nhistory\nD ${old}\n\n`;
  }
  let content = "";
  for (let index = 0; index < versions; index++) {
    content = `${append ? content : ""}history line ${index}\n`;
    const other = `unrelated version ${index}\n`;
    const fileChange =
      options.unchangedRange && index >= versions - 4 && index < versions - 1
        ? ""
        : `M 100644 inline ${file}\ndata ${content.length}\n${content}\n`;
    input += `commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> ${1700000000 + index} +0000\ndata 7\nhistory\n${fileChange}M 100644 inline other.txt\ndata ${other.length}\n${other}\n`;
  }
  git(origin, ["fast-import", "--quiet"], input);
  git(origin, ["reset", "--hard", "HEAD"]);
  git(origin, ["repack", "-adq"]);
  if (options.rename) {
    for (const next of ["first renamed.txt", "folder/second renamed.txt"]) {
      await fs.mkdir(path.dirname(path.join(origin, next)), { recursive: true });
      git(origin, ["mv", file, next]);
      await fs.appendFile(path.join(origin, next), `line added in ${next}\n`);
      git(origin, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-am",
        "rename and edit",
      ]);
      file = next;
    }
  }
  if (options.merge) {
    git(origin, ["branch", "side", "HEAD~1"]);
    for (const branch of ["main", "side"]) {
      git(origin, ["checkout", branch]);
      await fs.writeFile(path.join(origin, file), `${branch} content\n`);
      git(origin, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-am",
        branch,
      ]);
    }
    git(origin, ["checkout", "main"]);
    git(origin, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "merge",
      "--no-commit",
      "-s",
      "ours",
      "side",
    ]);
    await fs.writeFile(path.join(origin, file), "merged content\n");
    git(origin, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-am",
      "merge",
    ]);
  }
  git(root, ["clone", "--filter=blob:none", "--no-checkout", pathToFileURL(origin).href, seed]);
  const seedHead = git(origin, ["rev-parse", "HEAD"]).trim();
  await fs.writeFile(path.join(origin, file), "new tip\n");
  git(origin, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-am",
    "origin advanced",
  ]);
  const oracle = path.join(root, "oracle");
  git(origin, ["worktree", "add", "--detach", oracle, seedHead]);
  let sequence = 0;
  const reader = async () => {
    const base = path.join(root, `base-${sequence}`);
    const linked = path.join(root, `reader ${sequence++}`);
    await fs.cp(seed, base, { recursive: true });
    git(base, ["config", "gc.auto", "0"]);
    git(base, ["config", "maintenance.auto", "false"]);
    git(base, ["worktree", "add", "--detach", linked]);
    const packet = path.join(root, `packet-${sequence}`);
    const packs = async () =>
      (await fs.readdir(path.join(base, ".git/objects/pack"))).filter((name) =>
        name.endsWith(".pack"),
      );
    const before = await packs();
    const invoke = (args: string[], cwd = linked, extraEnv: NodeJS.ProcessEnv = {}) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(shim, ["-C", root, "-C", cwd, ...args], {
          cwd: root,
          env: { ...env, GIT_TRACE_PACKET: packet, ...extraEnv },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    const newPacks = async () => (await packs()).filter((name) => !before.includes(name));
    const requests = async () => {
      const trace = await fs.readFile(packet, "utf8").catch(() => "");
      return [...trace.matchAll(/fetch> want ([a-f0-9]+)/g)].map((match) => match[1]);
    };
    return { base, linked, invoke, newPacks, requests };
  };
  return { root, origin: oracle, file, git, reader, shim, env };
}

const historyLock = process.platform === "darwin" ? "lockf" : "flock";
const skipHistoryLock =
  (process.platform !== "linux" && process.platform !== "darwin") ||
  spawnSync(historyLock, [], { stdio: "ignore" }).error !== undefined;

it.skipIf(skipHistoryLock)("paces bundle verification and expensive all-ref logs per clone", () =>
  withHistoryFixture(async ({ root, env, reader, shim, git, origin }) => {
    const { base, linked, invoke } = await reader();
    const bundle = path.join(base, "-incremental bundle");
    git(origin, ["bundle", "create", bundle, "HEAD~1..HEAD"]);
    const script = await fs.readFile(shim, "utf8");
    await fs.writeFile(shim, script.replace("log_wait=30", "log_wait=1"));
    const probe = async () => {
      const directory = await fs.open(path.join(base, ".git"), "r");
      try {
        return spawnSync(
          historyLock,
          process.platform === "darwin" ? ["-s", "-t", "0", "3"] : ["-xn", "3"],
          { stdio: ["ignore", "ignore", "ignore", directory.fd] },
        ).status;
      } finally {
        await directory.close();
      }
    };
    const cases = [
      { args: ["--all"], locked: true, checkSibling: ["log", "--all", "--stat"] },
      { args: ["--all", "--stat"], locked: true, checkSibling: ["bundle", "verify", bundle] },
      { args: ["--all"], locked: true, offline: true },
      {
        args: ["--source", "--all"],
        locked: true,
        checkSibling: ["bundle", "verify", "--", path.basename(bundle)],
      },
      { args: ["--all", "--source", "--stdin"], locked: false },
      { args: ["--all", "-1"], locked: false },
      {
        args: ["--all", "-n-1"],
        locked: true,
        checkSibling: ["for-each-ref", "--sort=-committerdate"],
      },
      {
        args: ["--all", "-1", "--max-count=-1"],
        locked: true,
        checkSibling: ["fetch", "--filter=blob:none", "origin", "main"],
      },
      { args: ["--all", "-n", "-1"], locked: true },
      { args: ["--all", "--max-count=-1", "-1"], locked: false },
      { args: ["--all", "-n", "1", "--grep=history"], locked: true },
      { args: ["--grep", "history", "-2", "--all"], locked: true },
      { args: ["--all", "--max-count=2", "--", "folder/history file.txt"], locked: true },
      { args: ["--all", "--author=Fixture", "-n1"], locked: true },
      { args: ["--all", "-1", "--merges"], locked: true },
      { args: ["--all", "-1", "--min-parents=2"], locked: true },
      { args: ["--all", "-1", "-pShistory"], locked: true },
      { args: ["--all", "-1", "-wShistory"], locked: true },
      { args: ["--all", "-1", "-uShistory"], locked: true },
      { args: ["--all", "-1", "-zShistory"], locked: true },
      { args: ["--all", "-1", "--min-parents=+0"], locked: false },
      { args: ["--all", "-1", "--grep=history", "--skip-to", "-0"], locked: true },
      { args: ["--all", "-1", "--until=2001-01-01"], locked: true },
      { args: ["--all", "-1", "--since-as-filter=2024-01-01"], locked: true },
      { args: ["--all", "-1", "--grep=history", "--ignore-matching-lines", "-0"], locked: true },
      { args: ["--all", "-1", "--max-parents=-2"], locked: false },
      { args: ["--all", "-1", "--merges", "--no-min-parents"], locked: false },
      { args: ["--all", "-1", "--no-merges", "--no-max-parents"], locked: false },
      { args: ["--all", "-1", "--merges", "--no-max-parents"], locked: true },
      { args: ["--all", "--grep=history", "--decorate-refs-exclude", "-0"], locked: true },
      { args: ["--all", "-1", "--decorate-refs", "--merges"], locked: false },
      { args: ["--all", "--no-merges", "-n", "2"], locked: true },
      { args: ["--all", "-1", "--"], locked: false },
      { args: ["--all", "--grep=history", "--max-count=0"], locked: false },
      { args: ["--all", "--grep=history", "--max-count=+0"], locked: false },
      { args: ["--all", "-n-0", "--", "folder/history file.txt"], locked: false },
      { args: ["--all", "-n1", "-0", "--grep=history"], locked: false },
      { args: ["--all", "-1", "-n", "0", "--grep=history"], locked: false },
      { args: ["--all", "-n0", "--max-count", "1", "--grep=history"], locked: true },
      { args: ["--all", "-n1", "--grep=history", "--stdin"], locked: false },
      { args: ["--all", "-1", "--no-walk", "--grep=history"], locked: false },
      { args: ["--all", "-1", "--grep", "--stdin"], locked: true },
      { args: ["--grep=history", "-1"], locked: false },
      { args: ["--no-walk", "--all"], locked: false },
      { args: ["--all", "--no-walk=unsorted"], locked: false },
      { args: ["--all", "--no-walk=sorted", "--do-walk"], locked: true },
      { args: ["--", "--all"], locked: false },
      { args: ["--all", "--stdin"], locked: false },
      { args: ["--grep", "--all"], locked: false },
    ];
    for (const [index, { args, locked, offline, checkSibling }] of cases.entries()) {
      const trace = path.join(root, `log-${index}.json`);
      const fifo = path.join(root, `out-${index}`);
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const child = spawn(shim, ["-C", linked, "log", "--oneline", `--output=${fifo}`, ...args], {
        env: { ...env, GIT_TRACE2_EVENT: trace, GIT_NO_LAZY_FETCH: offline ? "1" : undefined },
      });
      const finished = new Promise<number | null>((resolve, reject) => {
        child.on("close", resolve);
        child.on("error", reject);
      });
      try {
        await vi.waitFor(
          async () => {
            const events = await fs.readFile(trace, "utf8");
            expect(events).toMatch(/"event":"cmd_name".*"name":"log"/);
          },
          { timeout: 4_000 },
        );
        const status = await probe();
        expect(status).not.toBeNull();
        expect(status !== 0).toBe(locked);
        if (checkSibling) {
          const started = performance.now();
          let outcome: number | null | undefined;
          const sibling = invoke(checkSibling, base).then(({ code }) => {
            outcome = code;
          });
          await vi.waitFor(() => expect(outcome).toBe(0), { timeout: 5_000 });
          await sibling;
          expect(performance.now() - started).toBeGreaterThanOrEqual(900);
          expect(await probe()).not.toBe(0);
        }
      } finally {
        child.stdin.end();
        const output = await fs.open(fifo, "r+");
        try {
          expect(await finished).toBe(0);
        } finally {
          await output.close();
        }
      }
      expect(await probe()).toBe(0);
    }
  }),
);

it.skipIf(skipHistoryLock)("paces local bundle fetches without waiting on standard input", () =>
  withHistoryFixture(async ({ root, origin, reader, git, env, shim }) => {
    const bundle = "local update.bundle";
    git(origin, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "bundle tip",
    ]);
    const tip = git(origin, ["rev-parse", "HEAD"]).trim();
    const cases = [
      { args: [bundle, "HEAD"], paced: true },
      { args: ["--filter=blob:none", bundle, "HEAD"], paced: true },
      { args: ["--stdin", bundle], paced: false },
    ];
    for (const [index, { args, paced }] of cases.entries()) {
      const { linked } = await reader();
      git(origin, ["bundle", "create", path.join(linked, bundle), "HEAD~1..HEAD"]);
      const readTip = () =>
        spawnSync("git", ["-C", linked, "cat-file", "-t", tip], {
          env: { ...env, GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" },
          encoding: "utf8",
        });
      expect(readTip().status).not.toBe(0);
      const trace = path.join(root, `bundle-fetch-${index}.json`);
      const result = spawnSync(shim, ["-C", linked, "fetch", "--no-write-fetch-head", ...args], {
        input: args.includes("--stdin") ? "HEAD\n" : "",
        env: {
          ...env,
          GIT_TRACE2_ENV_VARS: "OPENCLAW_GIT_LOG_ACTIVE",
          GIT_TRACE2_EVENT: trace,
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const events = await fs.readFile(trace, "utf8");
      expect(events.includes("OPENCLAW_GIT_LOG_ACTIVE")).toBe(paced);
      expect(events.includes("core.packedGitLimit=256m")).toBe(paced);
      expect(events.includes("core.packedGitWindowSize=32m")).toBe(paced);
      expect(events.includes("--no-filter")).toBe(args.includes("--filter=blob:none"));
      const imported = readTip();
      expect(imported.status, imported.stderr).toBe(0);
      expect(imported.stdout.trim()).toBe("commit");
    }
  }),
);

it.skipIf(process.platform === "win32")("keeps filtered directory imports recoverable", () =>
  withHistoryFixture(async ({ root, origin, reader, git }) => {
    const { base, linked, invoke, requests } = await reader();
    const multiline = path.join(root, "directory\npeer");
    await fs.symlink(origin, multiline, "dir");
    const peers = path.join(linked, "peers");
    await fs.mkdir(peers);
    const bundle = path.join(peers, "different.bundle");
    git(origin, ["bundle", "create", bundle, "main"]);
    const trailing = bundle + "\n";
    await fs.symlink(origin, trailing, "dir");
    const relative = path.relative(linked, trailing);
    git(linked, ["config", "url.peers/.insteadOf", "source:"]);
    git(linked, ["remote", "add", "peer", `source:${path.basename(trailing)}`]);
    git(linked, ["config", "--add", "remote.peer.url", relative]);
    const config = path.join(base, ".git", "config");
    const before = await fs.readFile(config);
    for (const [command, source] of [
      ["fetch", origin],
      ["pull", origin],
      ["fetch", multiline],
      ["pull", multiline],
      ["fetch", trailing],
    ] as const) {
      const rejected = await invoke([command, "--filter=blob:none", source, "main"]);
      expect(rejected.code).toBe(2);
      expect(rejected.stderr).toContain("Use a named remote with --filter");
      expect(await requests()).toEqual([]);
      expect(await fs.readFile(config)).toEqual(before);
    }

    const fetched = await invoke(["fetch", "--filter=blob:none", "peer", "main"]);
    expect(fetched.code, fetched.stderr).toBe(0);
    expect(git(linked, ["rev-parse", "FETCH_HEAD"])).toBe(git(origin, ["rev-parse", "main"]));
    expect(git(linked, ["config", "--get", "remote.peer.promisor"])).toBe("true\n");
    const stored = path.join(await fs.realpath(linked), relative);
    expect(git(linked, ["config", "--get-all", "remote.peer.url"])).toBe(
      `${stored}\n${relative}\n`,
    );
  }),
);

it.skipIf(skipHistoryLock)("paces absolute directory imports without registering the path", () =>
  withHistoryFixture(async ({ root, origin, reader, git, env, shim }) => {
    const tip = git(origin, ["rev-parse", "main"]).trim();
    const trailing = path.join(root, "trailing\n");
    await fs.symlink(origin, trailing, "dir");
    for (const [index, args] of [
      [origin, tip],
      [origin, "main"],
      [trailing, "main"],
      ["--stdin", origin],
    ].entries()) {
      const { base, linked } = await reader();
      const config = path.join(base, ".git", "config");
      const before = await fs.readFile(config);
      const trace = path.join(root, `directory-fetch-${index}.json`);
      const result = spawnSync(shim, ["-C", linked, "fetch", "--no-tags", ...args], {
        input: args.includes("--stdin") ? `${tip}\n` : "",
        env: {
          ...env,
          GIT_TRACE2_ENV_VARS: "OPENCLAW_GIT_LOG_ACTIVE",
          GIT_TRACE2_EVENT: trace,
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const events = await fs.readFile(trace, "utf8");
      expect(events.includes("OPENCLAW_GIT_LOG_ACTIVE")).toBe(!args.includes("--stdin"));
      expect(git(linked, ["rev-parse", "FETCH_HEAD"])).toBe(`${tip}\n`);
      expect(await fs.readFile(config)).toEqual(before);
    }
  }),
);

it.skipIf(skipHistoryLock)("paces filtered fetches and date sorts without holding up stdin", () =>
  withHistoryFixture(async ({ root, reader, git, env, shim, origin }) => {
    const { linked } = await reader();
    const tip = git(linked, ["rev-parse", "HEAD"]).trim();
    const sorted = ["for-each-ref", "--format=%(refname)", "--sort=-committerdate"];
    const fetch = [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      "--filter=blob:none",
    ];
    const update = "refs/heads/main:refs/remotes/probe/snapshot";
    const remoteHead = git(origin, ["rev-parse", "refs/heads/main"]).trim();
    git(origin, ["tag", "probe-tag", remoteHead]);
    git(origin, ["update-ref", "refs/heads/-topic", remoteHead]);
    const supportsRefStdin =
      spawnSync("git", ["-C", linked, "for-each-ref", "--stdin"], { env, input: "" }).status === 0;
    const supportsRefExclude =
      spawnSync("git", ["-C", linked, "for-each-ref", "--exclude=refs/tags/*", "--no-exclude"], {
        env,
        input: "",
      }).status === 0;
    const cases = [
      { args: sorted, paced: true },
      ...(supportsRefExclude
        ? [
            { args: [...sorted, "--exclude=refs/tags/*"], paced: false },
            {
              args: [
                ...sorted,
                "--exclude",
                "refs/tags/*",
                "--exclude=refs/remotes/*",
                "--no-exclude",
                "--count=1",
              ],
              paced: true,
            },
            { args: [...sorted, "--no-exclude", "--exclude=refs/heads/*"], paced: false },
          ]
        : []),
      { args: ["for-each-ref", "--sort=-version:committerdate"], paced: true },
      { args: ["for-each-ref", "--sort=v:*committerdate"], paced: true },
      { args: ["for-each-ref", "--sort=version:refname"], paced: false },
      { args: [...sorted, "--form=%(refname)", "--coun=1"], paced: true },
      {
        args: ["for-each-ref", "--fo", "%(refname)", "--cou", "1", "--sort=taggerdate"],
        paced: true,
      },
      { args: [...sorted, "--", "refs/heads/"], paced: false },
      { args: ["for-each-ref", "--sor=-committerdate", "--count=1"], paced: true },
      { args: ["for-each-ref", "--so", "creatordate"], paced: true },
      { args: ["for-each-ref", "--sort=-*committerdate", "--color=never", "--"], paced: true },
      { args: [...sorted, "--no-sort"], paced: false },
      { args: [...sorted, "--stdin", "--no-stdin"], paced: true },
      { args: ["for-each-ref", "--sort", "authordate:unix", "--count=1"], paced: true },
      { args: [...sorted, "refs/heads/"], paced: false },
      { args: [...sorted, "--stdin"], input: "refs/heads/\n", paced: false },
      { args: ["for-each-ref", "--sort=refname"], paced: false },
      { args: ["fetch", "origin", remoteHead, "--negotiation-tip=" + tip], paced: true },
      { args: ["fetch", "--", "origin", "+" + remoteHead + ":"], paced: true },
      { args: ["fetch", "--negotiation-tip", tip, "origin", "main"], paced: false },
      { args: ["fetch", "--stdin", "origin"], input: remoteHead + "\n", paced: false },
      { args: ["fetch", "--no-tags", "origin", update], paced: true },
      { args: ["fetch", "origin", "tag", "probe-tag"], paced: true },
      { args: ["fetch", "--", "origin", "-topic:refs/remotes/probe/dash"], paced: true },
      { args: ["fetch", "origin", ":refs/remotes/probe/head"], paced: true },
      { args: ["fetch", "origin", "main:refs/remotes/probe/short"], paced: true },
      { args: [...fetch, "--negotiation-tip=" + tip, "origin", "refs/heads/main"], paced: true },
      { args: [...fetch, "--stdin", "--no-stdin", "origin", "main"], paced: true },
      { args: [...fetch, "--stdin", "origin"], input: "refs/heads/main\n", paced: false },
      { args: ["fetch", "--no-tags", "--", "origin", "+" + update], paced: true },
      { args: ["fetch", "--stdin", "origin"], input: update + "\n", paced: false },
      { args: ["fetch", "--no-tags", "origin", "main"], paced: false },
    ];
    for (const [index, { args, input, paced }] of cases.entries()) {
      if (!supportsRefStdin && args[0] === "for-each-ref" && args.includes("--stdin")) {
        continue;
      }
      const trace = path.join(root, `ref-walk-${index}.json`);
      const result = spawnSync(shim, ["-C", linked, ...args], {
        input: input ?? "",
        env: {
          ...env,
          GIT_TRACE2_ENV_VARS: "OPENCLAW_GIT_LOG_ACTIVE",
          GIT_TRACE2_EVENT: trace,
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect((await fs.readFile(trace, "utf8")).includes("OPENCLAW_GIT_LOG_ACTIVE")).toBe(paced);
      if (args.includes(remoteHead)) {
        expect(git(linked, ["rev-parse", "FETCH_HEAD"]).trim()).toBe(remoteHead);
      }
      const destination = args.includes("tag")
        ? "refs/tags/probe-tag"
        : args.find((arg) => arg.includes(":refs/remotes/probe/"))?.split(":")[1];
      if (destination) {
        expect(git(linked, ["rev-parse", destination]).trim()).toBe(remoteHead);
      }
      if (args[0] === "for-each-ref") {
        expect(result.stdout).toBe(git(linked, args, input));
      }
    }
  }),
);

it.skipIf(skipHistoryLock)("paces detached moves, skipping quiet and attached checkouts", () =>
  withHistoryFixture(async ({ root, reader, git }) => {
    const { base, linked, invoke } = await reader();
    const hooks = path.join(root, "checkout-hooks");
    const output = path.join(root, "checkout-lock");
    const probe = process.platform === "darwin" ? "lockf -s -t 0 3" : "flock -xn 3";
    await fs.mkdir(hooks);
    await fs.writeFile(
      path.join(hooks, "post-checkout"),
      `#!/bin/sh
if ${probe} 3<${quoteCliArg(path.join(base, ".git"))}; then echo free; else echo held; fi >${quoteCliArg(output)}
`,
      { mode: 0o755 },
    );
    git(base, ["config", "core.hooksPath", hooks]);
    const head = git(linked, ["rev-parse", "HEAD"]).trim();
    const parent = git(linked, ["rev-parse", "HEAD^"]).trim();
    const check = async (args: string[], expected: string) => {
      await fs.rm(output, { force: true });
      const result = await invoke(args);
      expect(result.code, result.stderr).toBe(0);
      expect((await fs.readFile(output, "utf8")).trim()).toBe(expected);
    };
    await check(["checkout", "--detach", parent], "held");
    await check(["switch", "--detach", head], "held");
    await check(["switch", "-d", head], "free");
    await check(["checkout", "--detach", head.toUpperCase()], "free");
    await check(["checkout", "-q", "--detach", parent], "free");
    await check(["switch", "-c", "from+oid", head], "held");
    expect(git(linked, ["rev-parse", "HEAD"]).trim()).toBe(head);
    await check(["checkout", "-b", "attached", parent], "free");
    await check(["switch", "--detach", head], "free");
    await check(["switch", "-c", "same-tip", "from+oid"], "free");
    git(linked, ["switch", "--detach", parent]);
    await check(["checkout", "-b", "from-ref", "from+oid"], "held");
    git(linked, ["switch", "--detach", parent]);
    await check(["switch", "-q", "-c", "quiet", head], "free");
    git(linked, ["switch", "--detach", parent]);
    for (const [name, start, error] of [
      ["invalid", "unknown-start", "unknown-start"],
      ["bad..name", "from+oid", "bad..name"],
      ["attached", "from+oid", "attached"],
    ] as const) {
      const trace = path.join(root, name + ".json");
      const invalid = await invoke(["switch", "-c", name, start], linked, {
        GIT_TRACE2_ENV_VARS: "OPENCLAW_GIT_LOG_ACTIVE",
        GIT_TRACE2_EVENT: trace,
      });
      expect(invalid.code).not.toBe(0);
      expect(invalid.stderr).toContain(error);
      expect(await fs.readFile(trace, "utf8")).not.toContain("OPENCLAW_GIT_LOG_ACTIVE");
    }
    await check(["switch", "-C", "attached", head], "free");
    git(linked, ["switch", "--detach", parent]);
    await check(["switch", "-C", "@{-1}", head], "free");
    expect(git(linked, ["branch", "--show-current"]).trim()).toBe("attached");
    git(linked, ["switch", "--detach", parent]);
    await check(["switch", "-c", "implicit"], "free");
  }),
);

const fixtureAuthor = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];

it.skipIf(process.platform === "win32").each([
  { operation: "rebase", remoteFile: false },
  { operation: "merge", remoteFile: false },
  { operation: "merge", remoteFile: true },
])(
  "reuses the loose merge result during $operation (missing upstream file: $remoteFile)",
  ({ operation, remoteFile }) =>
    withHistoryFixture(async ({ root, file, git, reader, origin }) => {
      const { linked, invoke, requests } = await reader();
      const initial = git(linked, ["rev-parse", "HEAD"]).trim();
      const target = path.join(linked, file);
      const original = await fs.readFile(target, "utf8");
      const topic = "topic 4\n" + original;
      const tail = "upstream 5202\n";
      const bucket = (text: string) => git(linked, ["hash-object", "--stdin"], text).slice(0, 2);
      expect(bucket(topic)).toBe(bucket(topic + tail));

      await fs.appendFile(target, tail);
      git(linked, ["add", "--", file]);
      const missing = remoteFile
        ? git(origin, ["rev-parse", "HEAD~2:other.txt"]).trim()
        : undefined;
      if (missing) {
        git(linked, ["update-index", "--add", "--cacheinfo", `100644,${missing},remote.txt`]);
      }
      // Otherwise write-tree hydrates the promised file before the merge starts.
      const tree = git(linked, ["write-tree", "--missing-ok"]).trim();
      const upstream = git(linked, [
        ...fixtureAuthor,
        "commit-tree",
        tree,
        "-p",
        initial,
        "-m",
        "upstream",
      ]).trim();
      git(linked, ["read-tree", "HEAD"]);
      await fs.writeFile(target, topic);
      git(linked, [...fixtureAuthor, "commit", "-am", "topic"]);

      const topicHead = git(linked, ["rev-parse", "HEAD"]).trim();
      const trace = path.join(root, operation + ".trace");
      const args = operation === "merge" ? ["merge", "--no-ff", "--no-commit"] : ["rebase"];
      const result = await invoke([...fixtureAuthor, ...args, upstream], linked, {
        GIT_TRACE2_EVENT: trace,
        GIT_TRACE2_ENV_VARS: "OPENCLAW_GIT_LOG_ACTIVE",
      });
      expect(result.code, result.stderr).toBe(0);
      if (operation === "merge") {
        expect(git(linked, ["rev-parse", "HEAD"]).trim()).toBe(topicHead);
        expect(git(linked, ["rev-parse", "MERGE_HEAD"]).trim()).toBe(upstream);
        expect(git(linked, ["show", ":" + file])).toBe(topic + tail);
      } else {
        expect(git(linked, ["rev-parse", "HEAD^"]).trim()).toBe(upstream);
        expect(git(linked, ["show", "HEAD:" + file])).toBe(topic + tail);
      }
      expect(await fs.readFile(target, "utf8")).toBe(topic + tail);
      expect(await requests()).toEqual(missing ? [missing] : []);
      if (missing) {
        expect(git(linked, ["rev-parse", ":remote.txt"]).trim()).toBe(missing);
        expect(await fs.readFile(path.join(linked, "remote.txt"), "utf8")).toBe(
          git(origin, ["show", "HEAD~2:other.txt"]),
        );
      }
      const events = await fs.readFile(trace, "utf8");
      if (!skipHistoryLock) {
        expect(events.includes("OPENCLAW_GIT_LOG_ACTIVE")).toBe(remoteFile);
      }
      expect(events.includes("--exclude-promisor-objects")).toBe(false);
    }),
);

it.skipIf(process.platform === "win32")(
  "keeps hook-restaged blobs local while allowing a missing blob during commit",
  () =>
    withHistoryFixture(async ({ root, origin, git, reader }) => {
      const { base, linked, invoke, requests } = await reader();
      const before = "revision 160\n";
      const after = "revision 351\n";
      const bucket = (text: string) => git(linked, ["hash-object", "--stdin"], text).slice(0, 2);
      expect(bucket(before)).toBe(bucket(after));
      await fs.writeFile(path.join(linked, "other.txt"), before);
      git(linked, ["add", "--", "other.txt"]);
      const hook = path.join(base, "test hooks/pre-commit");
      git(base, ["config", "core.hooksPath", path.dirname(hook)]);
      await fs.mkdir(path.dirname(hook), { recursive: true });
      await fs.writeFile(
        hook,
        `#!/bin/sh
if test -x "$(git --exec-path)/git-upload-pack"; then
  test -x "$GIT_EXEC_PATH/git-upload-pack" || exit 1
fi
printf %s ${quoteCliArg(after)} > other.txt && git add -- other.txt\n`,
        { mode: 0o700 },
      );
      const trace = path.join(root, "restage.trace");
      const commit = [...fixtureAuthor, "commit", "-m", "restage"];
      const result = await invoke(commit, linked, { GIT_TRACE2_EVENT: trace });
      expect(result.code, result.stderr).toBe(0);
      expect(git(linked, ["show", "HEAD:other.txt"])).toBe(after);
      expect(await requests()).toEqual([]);
      const events = await fs.readFile(trace, "utf8");
      expect(events.includes("--exclude-promisor-objects")).toBe(false);

      const missing = git(origin, ["rev-parse", "HEAD~2:other.txt"]).trim();
      await fs.writeFile(hook, "#!/bin/sh\nexit 0\n");
      git(linked, ["update-index", "--cacheinfo", `100644,${missing},other.txt`]);
      const next = await invoke(commit);
      expect(next.code, next.stderr).toBe(0);
      expect(git(linked, ["rev-parse", "HEAD:other.txt"]).trim()).toBe(missing);
      expect(await requests()).toEqual([missing]);
      const tip = git(linked, ["rev-parse", "HEAD"]);
      await fs.writeFile(hook, "#!/bin/sh\necho rejected >&2\nexit 1\n");
      const rejected = await invoke([...commit, "--allow-empty"]);
      expect(rejected.code).toBe(1);
      expect(rejected.stderr).toContain("rejected");
      expect(git(linked, ["rev-parse", "HEAD"])).toBe(tip);
    }),
);

it.skipIf(process.platform === "win32")(
  "skips the promisor walk when a hook stages a newly installed pack",
  () =>
    withHistoryFixture(async ({ root, origin, git, reader }) => {
      const { base, linked, invoke, requests } = await reader();
      const content = "packed during commit\n";
      const blob = git(origin, ["hash-object", "-w", "--stdin"], content).trim();
      const prefix = path.join(root, "pending");
      const pack = git(origin, ["pack-objects", "-q", prefix], `${blob}\n`).trim();
      const hook = path.join(base, ".git/hooks/pre-commit");
      await fs.mkdir(path.dirname(hook), { recursive: true });
      await fs.writeFile(
        hook,
        `#!/bin/sh
set -e
git index-pack --stdin < ${quoteCliArg(`${prefix}-${pack}.pack`)} >/dev/null
git update-index --cacheinfo 100644,${blob},other.txt
`,
        { mode: 0o700 },
      );

      const trace = path.join(root, "packed.trace");
      const result = await invoke(
        [...fixtureAuthor, "commit", "--allow-empty", "-m", "packed"],
        linked,
        {
          GIT_TRACE2_EVENT: trace,
        },
      );
      expect(result.code, result.stderr).toBe(0);
      expect(git(linked, ["show", "HEAD:other.txt"])).toBe(content);
      expect(await requests()).toEqual([]);
      expect(await fs.readFile(trace, "utf8")).not.toContain("--exclude-promisor-objects");
    }),
);

it.skipIf(process.platform === "win32")(
  "fetches only the missing blob when a hook also restages a local one",
  () =>
    withHistoryFixture(async ({ origin, git, reader }) => {
      const { base, linked, invoke, requests } = await reader();
      const missing = git(origin, ["rev-parse", "HEAD~2:other.txt"]).trim();
      // The two revisions share a loose object directory cached before the hook runs.
      await fs.writeFile(path.join(linked, "other.txt"), "revision 160\n");
      git(linked, ["add", "--", "other.txt"]);
      const hook = path.join(base, ".git/hooks/pre-commit");
      await fs.mkdir(path.dirname(hook), { recursive: true });
      await fs.writeFile(
        hook,
        `#!/bin/sh
set -e
echo 'revision 351' > other.txt
git add -- other.txt
git update-index --add --cacheinfo 100644,${missing},cold.txt
`,
        { mode: 0o700 },
      );

      const result = await invoke([...fixtureAuthor, "commit", "-m", "mixed"]);
      expect(result.code, result.stderr).toBe(0);
      expect(git(linked, ["show", "HEAD:other.txt"])).toBe("revision 351\n");
      expect(git(linked, ["rev-parse", "HEAD:cold.txt"]).trim()).toBe(missing);
      expect(await requests()).toEqual([missing]);
    }),
);

it.skipIf(process.platform === "win32")(
  "bounds zero-context show patches for one full object ID in shared blobless clones",
  () =>
    withHistoryFixture(async ({ root, origin, file, git, reader, shim }) => {
      const { base, linked, invoke } = await reader();
      const tip = git(origin, ["rev-parse", "refs/heads/main"]).trim();
      const patch = ["show", "--format=", "-U0", tip];
      type TraceEvent = {
        event: string;
        sid?: string;
        argv?: string[];
        name?: string;
        ancestry?: string[];
        path?: string;
        exe?: string;
        pid?: number;
        child_id?: number;
      };
      let describeTrace = async () => "";
      const traceShow = async (name: string, args: string[], cwd = linked, offline = false) => {
        const trace = path.join(root, `show-${name}.trace`);
        const result = await invoke(args, cwd, {
          GIT_TRACE2_EVENT: trace,
          GIT_NO_LAZY_FETCH: offline ? "1" : undefined,
        });
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toBe(git(cwd, args));
        const events = (await fs.readFile(trace, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as TraceEvent);
        const commands = events
          .filter(({ event }) => event === "start")
          .map(({ argv }) => argv ?? []);
        const show = commands.find((argv) => argv.includes("show"));
        expect(show).toBeDefined();
        describeTrace = async () => {
          const owners = new Map<string, number>();
          const starts = events.flatMap((record, index) => {
            if (record.event !== "start") {
              return [];
            }
            const lineage = record.sid?.split("/") ?? [];
            const parent = lineage.length > 1 ? lineage.slice(0, -1).join("/") : undefined;
            for (const sid of [record.sid, lineage[0], parent]) {
              if (sid && !owners.has(sid)) {
                owners.set(sid, owners.size + 1);
              }
            }
            const commandName = events
              .slice(index + 1)
              .find(
                (event) => event.sid === record.sid && ["cmd_name", "start"].includes(event.event),
              )?.name;
            const probe = record.argv?.indexOf("--get-regexp") ?? -1;
            const ancestry = events.find(
              (event) => event.event === "cmd_ancestry" && event.sid === record.sid,
            )?.ancestry;
            return [
              {
                owner: owners.get(record.sid ?? "") ?? null,
                root: owners.get(lineage[0] ?? "") ?? null,
                parent: owners.get(parent ?? "") ?? null,
                command:
                  [
                    "config",
                    "show",
                    "fetch",
                    "rev-parse",
                    "cat-file",
                    "rev-list",
                    "log",
                    "remote",
                    "upload-pack",
                    "index-pack",
                    "pack-objects",
                    "maintenance",
                  ].find((command) => command === commandName) ?? "other",
                negotiation:
                  commandName === "fetch"
                    ? (["consecutive", "noop"].find((algorithm) =>
                        record.argv?.includes(`fetch.negotiationAlgorithm=${algorithm}`),
                      ) ?? "unclassified")
                    : undefined,
                ancestry: ancestry
                  ?.slice(0, 4)
                  .map((ancestor) =>
                    ["sh", "bash", "dash"].includes(ancestor)
                      ? "shell"
                      : (["git", "node", "nodejs", "bun"].find((label) => label === ancestor) ??
                        "other"),
                  ) ?? ["unavailable"],
                probe:
                  probe < 0
                    ? undefined
                    : record.argv?.[probe + 1] ===
                        "^(remote\\..*\\.(url|promisor|partialclonefilter)|core[.](sparsecheckout|packedgitwindowsize|packedgitlimit)|extensions[.]partialclone|log[.]follow)$"
                      ? "blobless-probe"
                      : record.argv?.[probe + 1] ===
                          "^remote\\..*\\.(skipfetchall|skipdefaultupdate)$"
                        ? "fetch-skip-probe"
                        : record.argv?.[probe + 1] ===
                            "^((core|extensions|url|http|credential|protocol|fetch|transfer|ssh|pack|index|fsck)\\.|safe\\.directory$|remote\\.origin\\.)"
                          ? "worktree-transport-probe"
                          : "other-regexp",
              },
            ];
          });
          const summary = `Trace2 starts: ${JSON.stringify(starts.slice(0, 32))}`;
          try {
            const { createHash } = await import("node:crypto");
            const runtimeExport = await import("./agent-git-shim.js").then(
              (module) => module.AGENT_GIT_SHIM,
              () => undefined,
            );
            const runtimeShim =
              typeof runtimeExport === "string" && Buffer.byteLength(runtimeExport) <= 1024 * 1024
                ? runtimeExport
                : undefined;
            const hash = (bytes: string | Uint8Array) =>
              createHash("sha256").update(bytes).digest("hex");
            const readBounded = async (
              filePath: string | undefined,
              limit: number,
              native = false,
            ) => {
              if (!filePath || !path.isAbsolute(filePath)) {
                return { state: "unresolved", data: undefined };
              }
              try {
                const handle = await fs.open(filePath, "r");
                try {
                  const stat = await handle.stat();
                  if (!stat.isFile() || stat.size > limit) {
                    return { state: "bounded-out", data: undefined };
                  }
                  if (native) {
                    if (!(stat.mode & 0o111)) {
                      return { state: "not-executable-elf", data: undefined };
                    }
                    const magic = Buffer.alloc(4);
                    const read = await handle.read(magic, 0, 4, 0);
                    if (read.bytesRead !== 4 || magic.toString("hex") !== "7f454c46") {
                      return { state: "not-executable-elf", data: undefined };
                    }
                  }
                  const data = await handle.readFile();
                  return data.length <= limit
                    ? { state: "read", data }
                    : { state: "bounded-out", data: undefined };
                } finally {
                  await handle.close();
                }
              } catch {
                return { state: "unavailable", data: undefined };
              }
            };
            const identity = (blob: Awaited<ReturnType<typeof readBounded>>) => ({
              state: blob.state,
              sha256: blob.data ? hash(blob.data) : null,
              bytes: blob.data?.length ?? null,
            });
            const testPath = expect.getState().testPath;
            const sourceRoot =
              testPath &&
              path.isAbsolute(testPath) &&
              testPath.replaceAll("\\", "/").endsWith("/src/infra/agent-git-shim.history.test.ts")
                ? path.resolve(path.dirname(testPath), "../..")
                : undefined;
            const files = await Promise.all(
              [
                "src/infra/agent-git-shim.ts",
                "src/infra/agent-git-shim-install.ts",
                "src/agents/worktrees/object-hydration.ts",
                "src/agents/worktrees/git-maintenance.ts",
                "src/agents/worktrees/checkout-git-config.ts",
                "src/agents/worktrees/base-fetch.ts",
                "src/agents/worktrees/base-ref.ts",
                "src/gateway/github-publication-base.ts",
              ].map(async (owner) => ({
                owner,
                blob: await readBounded(
                  sourceRoot ? path.join(sourceRoot, owner) : undefined,
                  1024 * 1024,
                ),
              })),
            );
            const installed = await readBounded(shim, 1024 * 1024);
            const installedText = installed.data?.toString("utf8");
            const header = installedText?.match(
              /^#!\/bin\/sh\ngit="((?:\\[\\$`"]|[^"\\$`\r\n])*)"\n/,
            );
            const nativePath = header?.[1]?.replace(/\\([\\$`"])/g, "$1");
            const installedBody =
              header && installed.data
                ? installed.data.subarray(Buffer.byteLength(header[0]))
                : undefined;
            const selectedNative = await readBounded(nativePath, 32 * 1024 * 1024, true);
            const checkedOutBytes = files[0]?.blob.data;
            const checkedOutSha = checkedOutBytes ? hash(checkedOutBytes) : null;
            const expectedBodySha =
              checkedOutSha === "374143c9afc85f1cb02b4406a1193568c3abc718b031ed624b2a03f7c9544732"
                ? "bc3156926fffcf2eead9cc429d269602bf7ee65a0402987e791e962fb0bf0913"
                : null;
            const runtimeSha = runtimeShim === undefined ? null : hash(runtimeShim);
            const producerBodySha = runtimeShim === undefined ? null : hash(`${runtimeShim}\n`);
            const catalog = [
              { owner: "installed-shim", basis: "shell", text: installedText },
              { owner: "runtime-shim", basis: "shell", text: runtimeShim },
              ...files.map(({ owner, blob }) => ({
                owner,
                basis: "source",
                text: blob.data?.toString("utf8"),
              })),
            ];
            const executablePath = (record: TraceEvent | undefined) => {
              const reported = events.find(
                (event) => event.event === "cmd_path" && event.sid === record?.sid,
              )?.path;
              return reported && path.isAbsolute(reported) ? reported : record?.argv?.[0];
            };
            const probeEvents = events.flatMap((record, index) =>
              record.event === "start" && record.argv?.includes("--get-regexp")
                ? [{ record, index }]
                : [],
            );
            const queries = [];
            for (const { record, index } of probeEvents.slice(0, 4)) {
              const argv = record.argv ?? [];
              const query = argv[argv.indexOf("--get-regexp") + 1];
              const boundedQuery =
                typeof query === "string" && query.length > 0 && query.length <= 4096
                  ? query
                  : undefined;
              const shellToken =
                boundedQuery === undefined ? "" : `'${boundedQuery.replaceAll("'", "'\\''")}'`;
              const needles =
                boundedQuery === undefined
                  ? []
                  : [
                      shellToken,
                      JSON.stringify(boundedQuery),
                      shellToken
                        .replaceAll("\\", "\\\\")
                        .replaceAll("`", "\\`")
                        .replaceAll("${", "\\${"),
                    ];
              const matches = catalog.flatMap(({ owner, basis, text }) => {
                const lines = text?.split("\n") ?? [];
                if (!lines.some((line) => line.includes("--get-regexp"))) {
                  return [];
                }
                return lines.flatMap((line, lineIndex) => {
                  if (
                    /^\s*(?:#|\/\/|\*)/.test(line) ||
                    !needles.some((needle) => line.includes(needle))
                  ) {
                    return [];
                  }
                  const argument = lines
                    .slice(Math.max(0, lineIndex - 2), lineIndex + 1)
                    .some((nearby) => nearby.includes("--get-regexp"));
                  return [
                    {
                      owner,
                      basis,
                      line: lineIndex + 1,
                      match: argument ? "near-query-flag" : "literal-in-query-owner",
                    },
                  ];
                });
              });
              const pidText = record.sid?.match(/-P([0-9a-f]{8})$/i)?.[1];
              const pid = pidText ? Number.parseInt(pidText, 16) : undefined;
              const parents =
                pid === undefined
                  ? []
                  : events.flatMap((exit, exitIndex) => {
                      if (
                        exit.event !== "child_exit" ||
                        exit.child_id === undefined ||
                        exit.pid !== pid ||
                        exitIndex <= index
                      ) {
                        return [];
                      }
                      const began = events.some(
                        (event, eventIndex) =>
                          eventIndex < index &&
                          event.event === "child_start" &&
                          event.sid === exit.sid &&
                          event.child_id === exit.child_id,
                      );
                      return began && exit.sid ? [exit.sid] : [];
                    });
              const parentRecord =
                parents.length === 1
                  ? events.find((event) => event.event === "start" && event.sid === parents[0])
                  : undefined;
              const nativeFile = executablePath(record);
              const actualNative =
                nativeFile === nativePath
                  ? selectedNative
                  : await readBounded(nativeFile, 32 * 1024 * 1024, true);
              const parentFile = executablePath(parentRecord);
              const parentNative = !parentRecord
                ? { state: "unresolved", data: undefined }
                : parentFile === nativePath
                  ? selectedNative
                  : parentFile === nativeFile
                    ? actualNative
                    : await readBounded(parentFile, 32 * 1024 * 1024, true);
              const literalOffset = (blob: typeof selectedNative) => {
                const offset =
                  boundedQuery !== undefined && blob.data ? blob.data.indexOf(boundedQuery) : -1;
                return offset < 0 ? null : offset;
              };
              const version = events.find(
                (event) => event.event === "version" && event.sid === record.sid,
              )?.exe;
              queries.push({
                owner: owners.get(record.sid ?? "") ?? null,
                queryState:
                  boundedQuery !== undefined
                    ? "bounded"
                    : query === undefined
                      ? "missing"
                      : "empty-or-oversized",
                querySha256: typeof query === "string" ? hash(query) : null,
                matches: matches.slice(0, 8),
                omittedMatches: Math.max(0, matches.length - 8),
                executable: identity(actualNative),
                selectedNativeLiteralOffset: literalOffset(selectedNative),
                executableLiteralOffset: literalOffset(actualNative),
                gitVersion:
                  version?.match(/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?(?=$|[^\d.])/)?.[0] ?? null,
                parentLink:
                  pid === undefined
                    ? "unavailable"
                    : parents.length === 1
                      ? "one-recorded-interval"
                      : parents.length
                        ? "ambiguous"
                        : "not-recorded",
                parentCandidate: parents.length === 1 ? (owners.get(parents[0]!) ?? null) : null,
                parentExecutable: identity(parentNative),
                parentLiteralOffset: literalOffset(parentNative),
              });
            }
            const attribution = {
              sourceFiles: files.map(({ owner, blob }) => Object.assign({ owner }, identity(blob))),
              sourceBinding: expectedBodySha
                ? "recognized"
                : checkedOutSha
                  ? "different"
                  : "unavailable",
              expectedBodySha256: expectedBodySha,
              runtimeExportSha256: runtimeSha,
              runtimeState:
                typeof runtimeExport !== "string"
                  ? "unavailable"
                  : runtimeShim === undefined
                    ? "bounded-out"
                    : "read",
              runtimeMatchesSource:
                expectedBodySha && runtimeSha ? runtimeSha === expectedBodySha : null,
              installed: identity(installed),
              header: header ? "producer-format" : "unrecognized",
              installedBodySha256: installedBody === undefined ? null : hash(installedBody),
              producerBodySha256: producerBodySha,
              installedMatchesProducer:
                installedBody === undefined || producerBodySha === null
                  ? null
                  : hash(installedBody) === producerBodySha,
              selectedNative: identity(selectedNative),
              queries,
              omittedStarts: Math.max(0, starts.length - 32),
              omittedQueries: Math.max(0, probeEvents.length - 4),
            };
            return `${summary}\nTrace2 attribution: ${JSON.stringify(attribution)}`;
          } catch {
            return `${summary}\nTrace2 attribution: {"state":"capture-unavailable"}`;
          }
        };
        return {
          settings: show?.filter((arg) => arg.startsWith("core.packedGit")),
          probes: commands.filter((argv) => argv.includes("--get-regexp")).length,
        };
      };
      const bounded = {
        settings: ["core.packedGitLimit=256m", "core.packedGitWindowSize=32m"],
        probes: 1,
      };
      const missing = await traceShow("missing", patch);
      const diagnostic = missing.probes === bounded.probes ? undefined : await describeTrace();
      expect(missing, diagnostic).toEqual(bounded);
      expect(await traceShow("present", ["show", "--unified=0", "--format=", tip])).toEqual(
        bounded,
      );
      expect(await traceShow("offline", patch, linked, true)).toEqual(bounded);
      const native = { settings: [], probes: 0 };
      expect(await traceShow("content", ["show", "--no-color", `${tip}:${file}`])).toEqual(native);
      expect(await traceShow("offline-path", ["show", `HEAD:${file}`], linked, true)).toEqual(
        native,
      );
      expect(await traceShow("value", ["show", "--line-prefix", "-U0", tip])).toEqual(native);
      expect(await traceShow("names", ["show", "-U0", "--name-only", tip])).toEqual(native);
      git(base, ["config", "core.packedGitLimit", "96m"]);
      expect((await traceShow("local", patch)).settings).toEqual(["core.packedGitWindowSize=32m"]);
      expect((await traceShow("ordinary", patch, origin)).settings).toEqual([]);
      expect(await traceShow("path", ["show", `${tip}:${file}`])).toEqual({
        settings: [],
        probes: 0,
      });
      expect(
        await traceShow("metadata", ["show", "-p", "-s", "--date=short", "--format=%H", tip]),
      ).toEqual({
        settings: [],
        probes: 0,
      });
    }),
);

it.skipIf(process.platform === "win32")(
  "bounds pack mappings during missing revision negotiation and respects explicit settings",
  () =>
    withHistoryFixture(async ({ root, origin, file, git, reader }) => {
      const target = git(origin, ["rev-parse", "refs/heads/main"]).trim();
      for (const configured of [false, true]) {
        const { base, linked, invoke } = await reader();
        if (configured) {
          git(base, ["config", "core.packedGitLimit", "96m"]);
        }
        const trace = path.join(root, `negotiate-${configured}.trace`);
        const result = await invoke(["show", `${target}:${file}`], linked, {
          GIT_TRACE2_EVENT: trace,
        });
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toBe("new tip\n");
        const commands = (await fs.readFile(trace, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
          .filter(({ event }) => event === "start")
          .map(({ argv }) => argv ?? []);
        const show = commands.find((argv) => argv.includes("show"));
        expect(show?.filter((arg) => arg.startsWith("core.packedGit"))).toEqual([]);
        const fetch = commands.find((argv) =>
          argv.includes("fetch.negotiationAlgorithm=consecutive"),
        );
        expect(fetch).toContain("core.packedGitWindowSize=32m");
        expect(fetch?.includes("core.packedGitLimit=256m")).toBe(!configured);
      }
    }),
);

it.skipIf(process.platform === "win32").each([
  { verb: "switch", order: "legacy origin last" },
  { verb: "checkout", order: "legacy origin last" },
  { verb: "switch", order: "origin first" },
  { verb: "checkout", order: "origin enrolled after alternate" },
])("fetches only from origin for cold $verb --detach ($order)", ({ verb, order }) =>
  withHistoryFixture(async ({ root, origin, file, git, reader }) => {
    const { base, linked, invoke, requests } = await reader();
    const target = git(origin, ["rev-parse", "refs/heads/main"]).trim();
    const blob = git(origin, ["rev-parse", `${target}:${file}`]).trim();
    if (order === "legacy origin last") {
      git(base, ["config", "extensions.partialClone", "origin"]);
    }
    if (order === "origin enrolled after alternate") {
      git(base, ["config", "--unset", "remote.origin.partialCloneFilter"]);
      git(base, ["config", "remote.origin.promisor", "false"]);
    }
    git(base, ["config", "remote../retired.bundle.partialclonefilter", "blob:none"]);
    if (order === "origin enrolled after alternate") {
      await fs.appendFile(
        path.join(base, ".git", "config"),
        '\n[remote "origin"]\n  partialCloneFilter = blob:none\n',
      );
    }
    const trace = path.join(root, "detach.trace");
    const result = await invoke([verb, "--detach", target], linked, { GIT_TRACE2_EVENT: trace });
    expect(result.code, result.stderr).toBe(0);
    expect(git(linked, ["rev-parse", "HEAD"]).trim()).toBe(target);
    expect(await fs.readFile(path.join(linked, file), "utf8")).toBe(
      git(origin, ["show", `${target}:${file}`]),
    );
    expect(await requests()).toEqual([target, blob]);
    const starts = (await fs.readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
      .filter((event) => event.event === "start");
    const fetches = starts.filter(({ argv }) => argv?.includes("fetch"));
    expect(fetches).toHaveLength(2);
    expect(fetches.filter(({ argv }) => argv?.includes("--refetch"))).toHaveLength(
      order === "origin first" ? 0 : 1,
    );
    expect(starts.filter(({ argv }) => argv?.includes("--exclude-promisor-objects"))).toEqual([]);
  }),
);

it.skipIf(process.platform === "win32")(
  "batches the three sides of a trivial merge without reading unchanged results",
  () =>
    withHistoryFixture(async ({ git, origin, reader }) => {
      const { invoke, requests, newPacks } = await reader();
      const refs = ["HEAD~5", "HEAD~3", "HEAD~1"] as const;
      const identical = ["merge-tree", refs[0], refs[1], refs[1]];
      expect(await invoke(identical)).toMatchObject({ code: 0, stdout: "" });
      expect(await requests()).toEqual([]);

      const args = ["merge-tree", "--trivial-merge", ...refs];
      const expected = git(origin, args);
      expect(expected).toContain("changed in both");
      expect(await invoke(args)).toMatchObject({ code: 0, stdout: expected });
      expect(await newPacks()).toHaveLength(1);
      expect(await requests()).toHaveLength(6);
      expect(await invoke(["merge-tree", ...refs])).toMatchObject({ code: 0, stdout: expected });
      expect(await requests()).toHaveLength(6);
    }),
);

it.skipIf(process.platform === "win32")(
  "skips blob discovery for a pickaxe search with a final count of zero",
  () =>
    withHistoryFixture(async ({ origin, file, git, reader }) => {
      const args = ["log", "--all", "-1", "--max-count=0", "-Shistory", "--", file];
      const { invoke, requests, newPacks } = await reader();
      const result = await invoke(args);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe(git(origin, args));
      expect(await requests()).toEqual([]);
      expect(await newPacks()).toEqual([]);
    }),
);

it.skipIf(process.platform === "win32")(
  "batches historical blobs while preserving native command output and path scope",
  () =>
    withHistoryFixture(async ({ origin, file, git, reader }) => {
      for (const args of [
        ["log", "-p", "--", file],
        ["log", "--stat", "--max-count=3", "--", file],
        ["log", "--patch", "HEAD~5..HEAD~1", "--", file],
        ["log", "--oneline", "-Shistory line 3", "HEAD~8..HEAD", "--", file],
        ["log", "--format=%H", "-S", "history line 3", "-n", "1", "--", file],
        ["log", "-G", "history line [34]", "--pickaxe-all", "--", file],
        ["log", "-Shistory line [34]", "--pickaxe-regex", "--", file],
        ["blame", "HEAD", "--", file],
        ["blame", file],
        ["diff", "HEAD~8", "HEAD~2", "--", file],
        ["diff", "HEAD~8..HEAD~2", "--", file],
        ["grep", "-n", "-G", "history", "HEAD~8", "HEAD~2", "--", file],
        ["log", "--oneline", "-Shistory"],
        ["log", "-Ghistory", "HEAD~8..HEAD~2"],
        ["log", "-p", "HEAD~8..HEAD~2"],
        ["log", "--stat", "HEAD~8..HEAD~2"],
        ["log", "--numstat", "HEAD~8..HEAD~2"],
        ["diff", "HEAD~8..HEAD~2"],
        ["grep", "-G", "version", "HEAD~8"],
        ["grep", "-e", "version", "HEAD~8"],
      ]) {
        const { invoke, newPacks, requests } = await reader();
        const result = await invoke(args);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout, args.join(" ")).toBe(git(origin, args));
        expect.soft(await newPacks(), args.join(" ")).toHaveLength(1);
        const wanted = await requests();
        expect.soft(new Set(wanted).size, args.join(" ")).toBe(wanted.length);
        const unrelated = git(origin, [
          "log",
          "--format=",
          "--raw",
          "--no-abbrev",
          "--",
          "other.txt",
        ]);
        if (args.includes(file)) {
          for (const oid of wanted) {
            expect(unrelated, args.join(" ")).not.toContain(oid);
          }
        }
        if (args[0] === "diff") {
          expect(wanted).toHaveLength(args.includes(file) ? 2 : 4);
        }
      }
      const { linked, invoke, newPacks } = await reader();
      for (const revision of ["HEAD~10", "HEAD~5", "HEAD~1"]) {
        const args = ["show", `${revision}:./history file.txt`];
        const result = await invoke(args, path.join(linked, "folder"));
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toBe(git(path.join(origin, "folder"), args));
      }
      expect(await newPacks()).toHaveLength(1);
    }),
);

it.skipIf(process.platform === "win32")(
  "shares overlapping blob prefetches across linked worktrees and keeps offline reads offline",
  () =>
    withHistoryFixture(async ({ root, origin, file, git, reader }) => {
      for (const overlap of [false, true]) {
        const { base, linked, invoke, newPacks, requests } = await reader();
        const peer = path.join(root, overlap ? "overlap peer" : "identical peer");
        git(base, ["worktree", "add", "--detach", peer]);
        const first = ["log", "-Shistory", ...(overlap ? ["HEAD~5..HEAD"] : []), "--", file];
        const second = ["log", "-Shistory", "--", file];
        const results = await Promise.all([invoke(first, linked), invoke(second, peer)]);
        for (const [index, result] of results.entries()) {
          expect(result.code, result.stderr).toBe(0);
          expect(result.stdout).toBe(git(origin, index === 0 ? first : second));
        }
        expect((await newPacks()).length).toBeLessThanOrEqual(overlap ? 2 : 1);
        const wanted = await requests();
        expect(new Set(wanted).size).toBe(wanted.length);
      }
      const bin = path.join(root, "failed-batch");
      await fs.mkdir(bin);
      const fetchLog = path.join(root, "failed-fetch.log");
      const uploadPack = path.join(bin, "upload-pack");
      await fs.writeFile(uploadPack, `#!/bin/sh\nprintf 'fetch\\n' >> "$1"\nexit 1\n`, {
        mode: 0o755,
      });
      const failed = await reader();
      git(failed.base, [
        "config",
        "remote.origin.uploadpack",
        `${quoteCliArg(uploadPack)} ${quoteCliArg(fetchLog)}`,
      ]);
      const failure = await failed.invoke(["log", "-p", "--", file]);
      expect(await fs.readFile(fetchLog, "utf8")).toBe("fetch\n");
      expect(await failed.newPacks()).toHaveLength(0);
      expect(await failed.requests()).toHaveLength(0);
      expect(failure.code).toBe(2);
      expect(failure.stderr).toContain("pathspec");
      const { invoke, newPacks, requests } = await reader();
      const result = await invoke(["log", "-p", "--", file], undefined, { GIT_NO_LAZY_FETCH: "1" });
      expect(result.code).not.toBe(0);
      expect((await invoke(["--no-lazy-fetch", "log", "-p", "--", file])).code).not.toBe(0);
      expect(await newPacks()).toHaveLength(0);
      expect(await requests()).toHaveLength(0);
      expect((await invoke(["blame"])).code).not.toBe(0);
      const metadata = ["log", "--format=%H", "--", file];
      expect((await invoke(metadata)).stdout).toBe(git(origin, metadata));
      expect(await requests()).toHaveLength(0);
      const noMatch = await reader();
      expect((await noMatch.invoke(["grep", "absent-pattern", "HEAD~1"])).code).toBe(1);
      const unsupported = ["show", "--format=short", `HEAD~1:${file}`];
      const shown = await invoke(unsupported);
      expect(shown.code, shown.stderr).toBe(0);
      expect(shown.stdout).toBe(git(origin, unsupported));
      expect(await requests()).toHaveLength(1);
    }),
);

it.skipIf(process.platform === "win32")(
  "batches oversized path-scoped pickaxe searches only after a missing-blob request",
  () =>
    withTempDir("agent-git-blob-bound-", async (root) => {
      const { origin, file, git, reader } = await historyFixture(root, 2050, false);
      const { invoke, requests } = await reader();
      const showArgs = ["show", `HEAD~1:${file}`];
      const showResult = await invoke(showArgs);
      expect(showResult.code, showResult.stderr).toBe(0);
      expect(showResult.stdout).toBe(git(origin, showArgs));
      expect(await requests()).toHaveLength(1);
      for (const args of [
        ["log", "--oneline", "-S", "selectThemeSettings"],
        ["-c", "log.follow=true", "log", "--oneline", "-S", "selectThemeSettings"],
        ["log", "-G", "history"],
        ["log", "-p"],
        ["blame", "HEAD", "--", file],
      ]) {
        const search = await reader();
        const searched = await search.invoke(args);
        expect.soft(await search.newPacks(), args.join(" ")).toHaveLength(0);
        expect.soft(await search.requests(), args.join(" ")).toHaveLength(0);
        expect.soft(searched.code, args.join(" ")).toBe(2);
        expect.soft(searched.stderr).toContain("pathspec");
        expect.soft(searched.stderr).toContain("git grep");
        expect.soft(searched.stderr).toContain("--since");
      }
      const scoped = await reader();
      const pickaxe = ["log", "--all", "-6", "--format=%h %s", "-S", "history line 0", "--", file];
      const coldTrace = path.join(root, "cold-trace.jsonl");
      const picked = await scoped.invoke(
        ["-c", "promisor.quiet=true", ...pickaxe.slice(0, -1), path.basename(file)],
        path.join(scoped.linked, path.dirname(file)),
        { GIT_TRACE2_EVENT: coldTrace },
      );
      expect(picked.code, picked.stderr).toBe(0);
      const expected = git(origin, pickaxe);
      expect(expected).not.toBe("");
      expect(picked.stdout).toBe(expected);
      expect(await scoped.newPacks()).toHaveLength(1);
      expect(new Set(await scoped.requests()).size).toBeGreaterThan(2048);
      const coldEvents = await fs.readFile(coldTrace, "utf8");
      expect(coldEvents.match(/"event":"start".*"--raw"/g)).toHaveLength(2);
      expect(coldEvents.match(/"event":"start".*"fetch"/g)).toHaveLength(1);

      const narrowed = await reader();
      for (const args of [
        ["log", "-S", "history", "--since=2023-11-14T22:45:00Z", "--", file],
        ["grep", "history", "HEAD~1", "--", file],
      ]) {
        const result = await narrowed.invoke(args);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toBe(git(origin, args));
      }
      const hydrated = await reader();
      const objects = git(hydrated.base, [
        "rev-list",
        "--objects",
        "--missing=print",
        "HEAD",
        "--",
        file,
      ])
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .map((line) => line.slice(1))
        .join("\n");
      git(
        hydrated.base,
        [
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "--filter=blob:none",
          "--no-auto-maintenance",
          "origin",
          "--stdin",
        ],
        objects + "\n",
      );
      const before = await hydrated.newPacks();
      const hydratedArgs = ["log", "--oneline", "-S", "history", "--", file];
      const warmTrace = path.join(root, "warm-trace.jsonl");
      const warmed = await hydrated.invoke(hydratedArgs, hydrated.linked, {
        GIT_TRACE2_EVENT: warmTrace,
      });
      expect(warmed.code, warmed.stderr).toBe(0);
      expect(warmed.stdout).toBe(git(origin, hydratedArgs));
      expect(await hydrated.newPacks()).toEqual(before);
      expect(await hydrated.requests()).toHaveLength(0);
      const warmEvents = await fs.readFile(warmTrace, "utf8");
      expect(warmEvents.match(/"event":"start".*"--raw"/g)).toHaveLength(1);
      expect(warmEvents).not.toMatch(/"event":"start".*"--no-walk"/);
      expect(warmEvents).not.toMatch(/"event":"start".*"fetch"/);
    }),
);

it.skipIf(process.platform !== "linux")("batches blame history without system clock tools", () =>
  withHistoryFixture(async ({ root, origin, file, git, reader }) => {
    const shim = path.join(root, "git");
    const script = await fs.readFile(shim, "utf8");
    await fs.writeFile(shim, script.replace("\n", "\ncommand() { return 127; }\n"));
    const { invoke, newPacks } = await reader();
    const args = ["blame", "HEAD", "--", file];
    const result = await invoke(args);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(git(origin, args));
    expect(await newPacks()).toHaveLength(1);
  }),
);

it.skipIf(process.platform === "win32")(
  "batches blame history across edited renames without unrelated blobs",
  () =>
    withTempDir("agent-git-renames-", async (root) => {
      const { origin, file, git, reader } = await historyFixture(root, 12, true, { rename: true });
      for (const mode of ["default", "flag", "environment", "relative", "follow"]) {
        const { linked, invoke, newPacks, requests } = await reader();
        const relative = mode === "relative";
        const prefix = mode === "flag" ? ["--literal-pathspecs"] : [];
        if (relative) {
          prefix.push("-c", "diff.relative=true");
        }
        if (mode === "follow") {
          prefix.push("-c", "log.follow=true");
        }
        const args = [
          ...prefix,
          "blame",
          "-L",
          "1,4",
          "HEAD",
          "--",
          relative ? path.basename(file) : file,
        ];
        const result = await invoke(
          args,
          relative ? path.join(linked, "folder") : linked,
          mode === "environment" ? { GIT_LITERAL_PATHSPECS: "1" } : {},
        );
        expect.soft(result.code, `${mode}: ${result.stderr}`).toBe(0);
        expect
          .soft(result.stdout, mode)
          .toBe(git(relative ? path.join(origin, "folder") : origin, args));
        expect.soft(await newPacks(), mode).toHaveLength(1);
        expect.soft(await requests(), mode).toHaveLength(13);
      }
      for (const args of [
        ["-c", "log.follow=true", "log", "-p", file],
        ["-c", "log.follow=true", "log", "-p", "--", file],
        ["log", "-p", "other.txt"],
      ]) {
        const { invoke } = await reader();
        const result = await invoke(args);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toBe(git(origin, args));
      }
    }),
);

it.skipIf(process.platform === "win32")(
  "prepares the endpoint content for a blame range with no file changes",
  () =>
    withTempDir("agent-git-blame-range-", async (root) => {
      const { origin, file, git, reader } = await historyFixture(root, 12, true, {
        unchangedRange: true,
      });
      for (const args of [
        ["blame", "HEAD~3..HEAD~1", "--", file],
        ["-c", "log.showRoot=false", "blame", "HEAD~11", "--", file],
      ]) {
        const { invoke, newPacks } = await reader();
        const result = await invoke(args);
        expect.soft(result.code, result.stderr).toBe(0);
        expect.soft(result.stdout).toBe(git(origin, args));
        expect.soft(await newPacks()).toHaveLength(1);
      }
    }),
);

it.skipIf(process.platform === "win32")("prepares every parent of a combined merge diff", () =>
  withTempDir("agent-git-combined-diff-", async (root) => {
    const { origin, file, git, reader } = await historyFixture(root, 12, true, { merge: true });
    for (const revisions of [["HEAD^!"], ["HEAD", "HEAD^1", "HEAD^2"]]) {
      const { invoke, newPacks } = await reader();
      const args = ["diff", ...revisions, "--", file];
      const result = await invoke(args);
      const expected = git(origin, args);
      expect(expected).toContain("diff --cc");
      expect.soft(result.code, result.stderr).toBe(0);
      expect.soft(result.stdout).toBe(expected);
      expect.soft(await newPacks()).toHaveLength(1);
    }
  }),
);
