import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temps = useAutoCleanupTempDirTracker(afterEach);
const exporter = resolve("scripts/pr-lib/export-tree.sh");

it.skipIf(process.platform === "win32")("removes its scratch on interruption", () => {
  const root = temps.make("pr-export-interrupt-");
  const output = join(root, "output");
  mkdirSync(output);
  const interrupt = join(root, "interrupt-git");
  writeFileSync(interrupt, '#!/bin/sh\nkill -TERM "$PPID"\n', { mode: 0o755 });
  const result = spawnSync("/bin/bash", ["-p", exporter, interrupt, root, "HEAD", output]);
  expect(result.status).toBe(143);
  expect(readdirSync(output)).toEqual([]);
});

it.skipIf(process.platform !== "linux")(
  "keeps literal POSIX path bytes at the requested revision",
  () => {
    const root = temps.make("pr-export-bytes-");
    const directory = Buffer.from("tools-[1]-\xff", "latin1");
    const executable = Buffer.from("run-\xfe\n", "latin1");
    const bytesPath = (parent: string | Buffer, name: Buffer) =>
      Buffer.concat([Buffer.from(parent), Buffer.from("/"), name]);
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-C",
          root,
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          ...args,
        ],
        { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
      );
    git("init", "-q");
    const selected = bytesPath(root, directory);
    mkdirSync(selected);
    writeFileSync(bytesPath(selected, executable), Buffer.from([0, 255, 10]), { mode: 0o755 });
    symlinkSync(executable, bytesPath(selected, Buffer.from("link")));
    mkdirSync(bytesPath(root, Buffer.from("tools-1-\xff", "latin1")));
    writeFileSync(bytesPath(root, Buffer.from("tools-1-\xff/other", "latin1")), "other");
    git("add", ".");
    git("commit", "-qm", "initial");
    const revision = git("rev-parse", "HEAD").toString().trim();
    writeFileSync(bytesPath(selected, executable), "later contents");
    git("commit", "-qam", "later revision");
    const out = bytesPath(root, Buffer.from("out-\xfd", "latin1"));
    mkdirSync(out);
    // POSIX argv accepts these bytes. Pass ASCII escapes through the JS
    // process API and let Bash construct both native arguments.
    const escaped = (bytes: Buffer) =>
      Array.from(bytes, (byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
    execFileSync("/bin/bash", [
      "-c",
      'printf -v out %b "$1"; printf -v selector %b "$2"; shift 2; exec /bin/bash -p "$@" "$out" "$selector"',
      "fixture",
      escaped(out),
      escaped(directory),
      exporter,
      "git",
      root,
      revision,
    ]);
    expect(readdirSync(out, { encoding: "buffer" })).toEqual([directory]);
    const result = bytesPath(out, directory);
    const file = bytesPath(result, executable);
    expect(readFileSync(file)).toEqual(Buffer.from([0, 255, 10]));
    expect(lstatSync(file).mode & 0o777).toBe(0o755);
    expect(readlinkSync(bytesPath(result, Buffer.from("link")), { encoding: "buffer" })).toEqual(
      executable,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "exports archive-equivalent bytes and modes with bounded object reads",
  () => {
    const root = temps.make("pr-export-tree-");
    const repo = join(root, "repo");
    mkdirSync(repo);
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env });
    git("init", "-q");
    git("config", "maintenance.auto", "false");
    git("config", "core.hooksPath", "/dev/null");
    mkdirSync(join(repo, "scripts/sub"), { recursive: true });
    writeFileSync(join(repo, "scripts/pr"), "#!/bin/sh\necho fixture\n");
    chmodSync(join(repo, "scripts/pr"), 0o755);
    writeFileSync(
      join(repo, 'scripts/sub/quote" tab\t line\n雪.bin'),
      Buffer.from([0, 255, 10, 13]),
    );
    writeFileSync(join(repo, "scripts/empty"), "");
    symlinkSync('sub/quote" tab\t line\n雪.bin', join(repo, "scripts/link"));
    for (let i = 0; i < 100; i++) {
      mkdirSync(join(repo, `unrelated/${i}`), { recursive: true });
      writeFileSync(join(repo, `unrelated/${i}/file`), `unrelated ${i}`);
    }
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    git("repack", "-ad", "--window=0");
    git("config", "uploadpack.allowFilter", "true");

    const inline = readFileSync("scripts/pr", "utf8")
      .split("<<'EOF_WRAPPER_GIT'\n")[1]!
      .split("\nEOF_WRAPPER_GIT")[0]!;
    const revisionTrace = join(root, "revisions.trace");
    const revisions = execFileSync(
      process.execPath,
      ["--input-type=module", "-", "git", "revisions", repo, "HEAD", "scripts/pr", "scripts/sub"],
      { input: inline, env: { ...env, GIT_TRACE_PACK_ACCESS: revisionTrace } },
    );
    expect(revisions).toEqual(git("rev-parse", "HEAD:scripts/pr", "HEAD:scripts/sub"));
    expect(readFileSync(revisionTrace, "utf8").trim().split("\n").length).toBeLessThanOrEqual(4);

    const inventory = (directory: string): unknown[] =>
      readdirSync(directory)
        .toSorted()
        .flatMap((name): unknown[] => {
          const path = join(directory, name);
          const stat = lstatSync(path);
          return stat.isDirectory()
            ? [[name, inventory(path)]]
            : [
                [
                  name,
                  stat.isSymbolicLink() ? "symlink" : stat.mode & 0o777,
                  stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path),
                ],
              ];
        });
    const supportsNoLazyFetch =
      spawnSync("git", ["--no-lazy-fetch", "--version"], { env }).status === 0;
    const objects = (directory: string) =>
      git("-C", directory, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
    const tracedGit = join(root, "traced-git");
    // A project-scoped launcher selects its runtime from the caller's cwd.
    const commands = join(root, "commands");
    mkdirSync(commands);
    mkdirSync(join(root, "node-bin"));
    writeFileSync(join(root, ".node-version"), process.version);
    writeFileSync(
      join(root, "node-bin/node"),
      '#!/bin/sh\n[ -f .node-version ] || exit 73\nexec "$PR_FIXTURE_NODE" "$@"\n',
      { mode: 0o755 },
    );
    for (const name of ["mktemp", "cmp", "rm"]) {
      const path = execFileSync("/bin/sh", ["-c", 'command -v "$1"', "fixture", name], {
        encoding: "utf8",
      }).trim();
      symlinkSync(path, join(commands, name));
    }
    writeFileSync(
      tracedGit,
      `#!/bin/sh
case "$*" in
  *" cat-file --batch"*)
    if [ -p /dev/stdin ] && [ -p /dev/stdout ]; then
      echo "duplex pipes" >> "$0.probes"
    else
      echo "one-way" >> "$0.probes"
    fi
    ;;
esac
PATH="$PR_FIXTURE_PATH" exec git "$@"
`,
      { mode: 0o755 },
    );
    const originalIndex = readFileSync(join(repo, ".git/index"));
    for (const paths of [["scripts"], []]) {
      const suffix = paths.length ? "selected" : "full";
      const expected = join(root, `${suffix}-archive`);
      const actual = join(root, `${suffix}-export`);
      mkdirSync(expected);
      mkdirSync(actual);
      const archive = join(root, `${suffix}.tar`);
      git("-c", "tar.umask=0022", "archive", `--output=${archive}`, "HEAD", "--", ...paths);
      execFileSync("tar", ["-xpf", archive, "-C", expected]);
      const before = objects(repo);
      const trace = join(root, `${suffix}.trace`);
      execFileSync("/bin/bash", ["-p", exporter, tracedGit, repo, "HEAD", actual, ...paths], {
        cwd: root,
        env: {
          ...env,
          PATH: `node-bin:${commands}`,
          PR_FIXTURE_PATH: process.env.PATH,
          PR_FIXTURE_NODE: process.execPath,
          GIT_TRACE_PACK_ACCESS: trace,
        },
      });
      expect(inventory(actual)).toEqual(inventory(expected));
      if (supportsNoLazyFetch) {
        expect(objects(repo)).toEqual(before);
      }
      const partial = join(root, `${suffix}-partial`);
      git(
        "clone",
        "--quiet",
        "--no-checkout",
        "--filter=blob:none",
        pathToFileURL(repo).href,
        partial,
      );
      const hydrated = join(root, `${suffix}-hydrated`);
      mkdirSync(hydrated);
      const events = join(root, `${suffix}-fetch.jsonl`);
      execFileSync("bash", ["-p", exporter, "git", partial, "HEAD", hydrated, ...paths], {
        env: { ...env, GIT_TRACE2_EVENT: events },
      });
      expect(inventory(hydrated)).toEqual(inventory(expected));
      if (paths.length) {
        const warm = join(root, "warm-subtree");
        mkdirSync(warm);
        const cached = objects(partial);
        execFileSync("bash", ["-p", exporter, "git", partial, "HEAD", warm, "scripts/sub"], {
          env: { ...env, GIT_TRACE2_EVENT: events },
        });
        expect(inventory(join(warm, "scripts/sub"))).toEqual(
          inventory(join(expected, "scripts/sub")),
        );
        if (supportsNoLazyFetch) {
          expect(objects(partial)).toEqual(cached);
        }
      }
      const fetches = readFileSync(events, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
        .filter((event) => event.event === "child_start" && event.argv?.includes("fetch"));
      expect(fetches).toHaveLength(1);
      const missing = execFileSync(
        "git",
        [
          "-C",
          partial,
          "rev-list",
          "--objects",
          "--missing=print",
          "--quiet",
          "--max-count=1",
          "HEAD",
        ],
        { env, encoding: "utf8" },
      );
      expect(missing.split("\n").filter((line) => line.startsWith("?"))).toHaveLength(
        paths.length ? 100 : 0,
      );
      if (paths.length) {
        expect(readFileSync(trace, "utf8").trim().split("\n").length).toBeLessThanOrEqual(9);
      }
    }
    expect(readFileSync(`${tracedGit}.probes`, "utf8")).toBe("one-way\n".repeat(4));
    expect(readFileSync(join(repo, ".git/index"))).toEqual(originalIndex);
  },
);
