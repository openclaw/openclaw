import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withWorktreeGitConfig } from "../agents/worktrees/checkout-git-config.js";
import { runGitBuffered, runGitBytes } from "../agents/worktrees/git.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { runCommandBuffered } from "../process/exec.js";
import {
  beginSandboxReviewBase,
  importSandboxReviewBase,
} from "./github-pr-workspace-review-base.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_AUTHOR_NAME: "Source fixture",
  GIT_AUTHOR_EMAIL: "source@example.test",
  GIT_COMMITTER_NAME: "Source fixture",
  GIT_COMMITTER_EMAIL: "source@example.test",
};

async function fixture() {
  const root = temporary.make("review-base-staging-");
  const command = (argv: string[], input?: Buffer | string, extraEnv?: NodeJS.ProcessEnv) =>
    runCommandBuffered(argv, { cwd: root, env: { ...env, ...extraEnv }, input, timeoutMs: 10_000 });
  const git = async (...args: string[]) => {
    const result = await command(["git", ...args]);
    expect(result.code, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const write = async (name: string, contents: string) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  };
  const source = [
    "source.txt",
    "skills/source/SKILL.md",
    ".agents/skills/source/SKILL.md",
    "literal[1].txt",
    "space file.txt",
    ...(process.platform === "win32"
      ? []
      : ["tab\tfile.txt", "line\nfile.txt", "colon:file.txt", "back\\slash.txt", "café.txt"]),
  ];
  const removed = "removed.txt";
  const omitted = "omitted/source.txt";
  await git("init", "--quiet");
  for (const name of [...source, removed, omitted]) {
    await write(name, "original source\n");
  }
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "Source fixture");
  const reviewCommit = await git("rev-parse", "HEAD");
  const packed = await command(["git", "pack-objects", "--stdout", "--revs"], `${reviewCommit}\n`);
  expect(packed.code, packed.stderr.toString()).toBe(0);
  const native = await command(["sh", "-c", "command -v git"]);
  expect(native.code).toBe(0);
  const bin = path.join(temporary.make("review-base-old-guest-"), "bin");
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "git"),
    [
      "#!/bin/sh",
      'case "$*" in *"sparse-checkout check-rules"*) echo "error: unsupported guest Git subcommand check-rules" >&2; exit 129 ;; esac',
      `exec ${quoteCliArg(native.stdout.toString().trim())} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const sandbox = {
    containerWorkdir: root,
    backend: {
      runShellCommand: async (params: {
        script: string;
        args?: string[];
        stdin?: Buffer | string;
      }) => {
        const result = await command(
          ["sh", "-c", params.script, "review-base-fixture", ...(params.args ?? [])],
          params.stdin,
          { PATH: `${bin}${path.delimiter}${env.PATH ?? ""}` },
        );
        if (result.code === null) {
          throw new Error("Fixture shell did not exit");
        }
        return { ...result, code: result.code };
      },
    },
  };
  const install = async (sourcePaths?: ReadonlySet<string>) => {
    const staging =
      sourcePaths === undefined
        ? undefined
        : {
            inventory: await beginSandboxReviewBase(sandbox),
            paths: sourcePaths,
          };
    return await withWorktreeGitConfig(root, true, {}, (policy) =>
      importSandboxReviewBase({
        sandbox,
        reviewCommit,
        source: staging,
        pack: packed.stdout,
        host: { root, git: policy },
      }),
    );
  };
  return { root, git, command, write, source, removed, omitted, reviewCommit, install, sandbox };
}

it.each(["full", "non-cone", "cone"])(
  "stages admitted source without injected skill overlays (checkout=%s)",
  async (sparse) => {
    const f = await fixture();
    if (sparse === "cone") {
      await f.git("sparse-checkout", "set", "--cone", "skills/source", ".agents/skills/source");
    } else if (sparse === "non-cone") {
      await f.git(
        "sparse-checkout",
        "set",
        "--no-cone",
        "/*",
        "!/omitted/",
        "!/excluded/",
        "!/skills/injected/",
        "!/.agents/skills/injected/",
      );
    }
    for (const name of f.source) {
      await f.write(name, "updated source\n");
    }
    await fs.unlink(path.join(f.root, f.removed));
    const added = "new source.txt";
    await f.write(added, "new source\n");
    const excluded = "excluded/new source.txt";
    await f.write(excluded, "new excluded source\n");
    const overlays = ["skills/injected/SKILL.md", ".agents/skills/injected/SKILL.md"];
    for (const name of overlays) {
      await f.write(name, "injected skill\n");
      await fs.chmod(path.join(f.root, name), 0o444);
    }
    const sourcePaths = new Set([...f.source, f.removed, f.omitted, added, excluded]);
    await f.git("update-ref", "refs/openclaw/review-base", f.reviewCommit);
    const index = await f.git("write-tree");
    await fs.writeFile(path.join(f.root, ".git/index.lock"), "synthetic busy index\n");
    await expect(f.install(sourcePaths)).rejects.toThrow("index.lock");
    expect(
      (await f.command(["git", "rev-parse", "--verify", "--quiet", "refs/openclaw/review-base"]))
        .code,
    ).toBe(1);
    await fs.unlink(path.join(f.root, ".git/index.lock"));
    expect(await f.git("write-tree")).toBe(index);
    await f.install(sourcePaths);
    for (const name of f.source) {
      expect(await f.git("show", `:${name}`)).toBe("updated source");
    }
    expect(await f.git("show", `:${added}`)).toBe("new source");
    if (sparse !== "full") {
      expect(await f.git("ls-files", "--", excluded)).toBe("");
    } else {
      expect(await f.git("show", `:${excluded}`)).toBe("new excluded source");
    }
    expect(await fs.readFile(path.join(f.root, excluded), "utf8")).toBe("new excluded source\n");
    expect(await f.git("ls-files", "--", f.removed, ...overlays)).toBe("");
    expect(await f.git("show", `:${f.omitted}`)).toBe("original source");
    expect(await f.git("rev-parse", "refs/openclaw/review-base")).toBe(f.reviewCommit);
    for (const name of overlays) {
      expect(await fs.readFile(path.join(f.root, name), "utf8")).toBe("injected skill\n");
    }
    if (sparse !== "full") {
      expect(await f.git("config", "--bool", "core.sparseCheckout")).toBe("true");
      await expect(fs.stat(path.join(f.root, f.omitted))).rejects.toMatchObject({ code: "ENOENT" });
    }
    await f.write("source.txt", "staged only\n");
    await f.git("add", "source.txt");
    await f.write("source.txt", "unstaged only\n");
    const partialIndex = await f.git("write-tree");
    await f.install();
    expect(await f.git("write-tree")).toBe(partialIndex);
    expect(await f.git("show", ":source.txt")).toBe("staged only");
    expect(await fs.readFile(path.join(f.root, "source.txt"), "utf8")).toBe("unstaged only\n");
  },
);

it.each(["inventory", "pack"])(
  "preserves the retry checkpoint after losing the %s response",
  async (phase) => {
    const f = await fixture();
    await f.write("source.txt", "updated before lost response\n");
    await f.git("update-ref", "refs/openclaw/review-base", f.reviewCommit);
    const shell = f.sandbox.backend.runShellCommand.bind(f.sandbox.backend);
    const interrupted = vi
      .spyOn(f.sandbox.backend, "runShellCommand")
      .mockImplementation(async (params) => {
        const result = await shell(params);
        if (
          phase === "pack"
            ? params.stdin
            : params.script.includes("git update-ref -d refs/openclaw/review-base")
        ) {
          expect(result.code).toBe(0);
          throw new Error("lost sandbox response");
        }
        return result;
      });
    try {
      await expect(f.install(new Set(f.source))).rejects.toThrow("lost sandbox response");
    } finally {
      interrupted.mockRestore();
    }
    if (phase === "inventory") {
      expect(
        (await f.command(["git", "rev-parse", "--verify", "--quiet", "refs/openclaw/review-base"]))
          .code,
      ).toBe(1);
      await f.install(new Set(f.source));
    }
    expect(await f.git("rev-parse", "refs/openclaw/review-base")).toBe(f.reviewCommit);
    expect(await f.git("show", ":source.txt")).toBe("updated before lost response");
  },
);

it("stages an admitted file-to-directory replacement without unadmitted children", async () => {
  const f = await fixture();
  await fs.unlink(path.join(f.root, "source.txt"));
  await f.write("source.txt/readme.md", "admitted child\n");
  await f.write("source.txt/local.txt", "unadmitted child\n");
  await f.install(new Set(["source.txt", "source.txt/readme.md"]));
  expect(await f.git("ls-files", "--", "source.txt")).toBe("source.txt/readme.md");
  expect(await f.git("show", ":source.txt/readme.md")).toBe("admitted child");
  expect(await fs.readFile(path.join(f.root, "source.txt/local.txt"), "utf8")).toBe(
    "unadmitted child\n",
  );
});

it.skipIf(process.platform === "win32")(
  "stages a tracked directory replaced by a symlink without following obsolete children",
  async () => {
    const f = await fixture();
    await fs.rm(path.join(f.root, "skills/source"), { recursive: true });
    await f.write("skills/target/SKILL.md", "unadmitted target contents\n");
    await fs.symlink("target", path.join(f.root, "skills/source"));
    await f.install(new Set(["skills/source", "skills/source/SKILL.md"]));
    expect(await f.git("ls-files", "--", "skills/source")).toBe("skills/source");
    expect(await f.git("show", ":skills/source")).toBe("target");
    expect(await f.git("ls-files", "--", "skills/target")).toBe("");
    expect(await fs.readFile(path.join(f.root, "skills/target/SKILL.md"), "utf8")).toBe(
      "unadmitted target contents\n",
    );
  },
);

it.each([
  { rule: "/skills/source/   \n", included: true },
  { rule: "\uFEFF/skills/source/\n", included: true },
  { rule: "/skills/source/\\ \n", included: false },
])("uses normal sparse-file parsing for $rule", async ({ rule, included }) => {
  const f = await fixture();
  await f.git("config", "core.sparseCheckout", "true");
  await f.git("config", "core.sparseCheckoutCone", "false");
  const rulesFile = path.join(f.root, ".git/info/sparse-checkout");
  await fs.writeFile(rulesFile, rule);
  await f.write("skills/source/SKILL.md", "updated sparse source\n");
  await f.install(new Set(["skills/source/SKILL.md"]));
  expect(await f.git("show", ":skills/source/SKILL.md")).toBe(
    included ? "updated sparse source" : "original source",
  );
  expect(await fs.readFile(rulesFile, "utf8")).toBe(rule);
});

it.each(["missing", "empty"])(
  "preserves native sparse fallback for a %s rules file",
  async (rules) => {
    const f = await fixture();
    await f.git("config", "core.sparseCheckout", "true");
    await f.git("config", "core.sparseCheckoutCone", "false");
    const rulesFile = path.join(f.root, ".git/info/sparse-checkout");
    if (rules === "empty") {
      await fs.writeFile(rulesFile, "");
    } else {
      await fs.rm(rulesFile, { force: true });
    }
    await f.write("source.txt", "sparse fallback source\n");
    await f.install(new Set(["source.txt"]));
    expect(await f.git("show", ":source.txt")).toBe(
      rules === "missing" ? "sparse fallback source" : "original source",
    );
    expect(await f.git("config", "--bool", "core.sparseCheckout")).toBe("true");
    if (rules === "empty") {
      expect(await fs.readFile(rulesFile, "utf8")).toBe("");
    } else {
      await expect(fs.stat(rulesFile)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "preserves native unrestricted fallback for unreadable sparse rules",
  async () => {
    const f = await fixture();
    await f.git("config", "core.sparseCheckout", "true");
    await f.git("config", "core.sparseCheckoutCone", "false");
    const rulesFile = path.join(f.root, ".git/info/sparse-checkout");
    await fs.writeFile(rulesFile, "/excluded/\n");
    await fs.chmod(rulesFile, 0o000);
    try {
      expect(
        (await f.command(["sh", "-c", 'test -r "$1"', "permissions-fixture", rulesFile])).code,
      ).toBe(1);
      await f.write("source.txt", "unreadable rules fallback\n");
      await f.install(new Set(["source.txt"]));
      expect(await f.git("show", ":source.txt")).toBe("unreadable rules fallback");
      expect(await f.git("config", "--bool", "core.sparseCheckout")).toBe("true");
    } finally {
      await fs.chmod(rulesFile, 0o600);
    }
  },
);

it("removes cached deletions without admitting new unselected source content", async () => {
  const f = await fixture();
  await fs.unlink(path.join(f.root, "source.txt"));
  await f.write("not-admitted.txt", "unselected source\n");
  await f.install(new Set());
  expect(await f.git("ls-files", "--", "source.txt", "not-admitted.txt")).toBe("");
  expect(await fs.readFile(path.join(f.root, "not-admitted.txt"), "utf8")).toBe(
    "unselected source\n",
  );
});

it("explains a pending sandbox merge without changing its work or index", async () => {
  const f = await fixture();
  await f.write("source.txt", "saved merge work\n");
  const index = await f.git("write-tree");
  await fs.writeFile(path.join(f.root, ".git/MERGE_HEAD"), `${f.reviewCommit}\n`);
  await expect(f.install(new Set(f.source))).rejects.toThrow(
    "Finish the pending sandbox Git merge",
  );
  expect(await f.git("write-tree")).toBe(index);
  expect(await fs.readFile(path.join(f.root, "source.txt"), "utf8")).toBe("saved merge work\n");
  expect(await fs.readFile(path.join(f.root, ".git/MERGE_HEAD"), "utf8")).toBe(
    `${f.reviewCommit}\n`,
  );
});

it.each([false, true])(
  "does not turn an empty source selection into blanket staging (sparse-filtered=%s)",
  async (filtered) => {
    const f = await fixture();
    await f.write("source.txt", "unstaged source\n");
    const sourcePaths = new Set<string>();
    if (filtered) {
      await f.git("sparse-checkout", "set", "--no-cone", "/*", "!/excluded/");
      const name = "excluded/new source.txt";
      await f.write(name, "excluded source\n");
      sourcePaths.add(name);
    }
    const index = await f.git("write-tree");
    await f.install(sourcePaths);
    expect(await f.git("write-tree")).toBe(index);
    expect(await f.git("rev-parse", "refs/openclaw/review-base")).toBe(f.reviewCommit);
  },
);

it("retains bounded and redacted Git diagnostics", async () => {
  const token = `ghp_${"x".repeat(36)}`;
  const diagnostic = `\u001b[31mfatal: synthetic staging failure\u001b[0m\nhttps://example.test/private?token=${token}\nGH_TOKEN=${token}\n${"é".repeat(2048)}`;
  const failure = await importSandboxReviewBase({
    host: {
      root: "/unused-fixture",
      git: { worker: { buffered: runGitBuffered, text: runGitBytes } },
    },
    sandbox: {
      containerWorkdir: "/unused-fixture",
      backend: {
        runShellCommand: async () => ({
          code: 1,
          stdout: Buffer.from("private command output"),
          stderr: Buffer.from(diagnostic),
        }),
      },
    },
    reviewCommit: "a".repeat(40),
    pack: Buffer.alloc(0),
  }).catch((error: unknown) => error);
  if (!(failure instanceof Error)) {
    throw new Error("Expected a review-base Git failure");
  }
  expect(failure.message).toContain("fatal: synthetic staging failure");
  expect(failure.message).not.toMatch(/example\.test|private command output/u);
  expect(failure.message).not.toContain("\u001b");
  expect(failure.message).not.toContain(token);
  expect(Buffer.byteLength(failure.message)).toBeLessThan(1300);
});
