import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createBaselineFixture,
  failRestore,
  reuseBaselineFixture,
} from "./pr-baseline-native.test-support.js";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ruleFiles = [
  ".gitignore",
  "docs/.gitignore",
  ".saved-excludes",
  ".rule-config",
  "settings/git/ignore",
  "settings/.config/git/ignore",
];
function createFixture(root: string, rules: string[] = []) {
  const f = createBaselineFixture(root, 2, "IMPORTANT", (repo) => {
    if (rules.includes(".rule-config")) {
      writeFileSync(join(repo, ".active-patterns"), "/docs/added.md\n");
    }
    for (const path of rules.filter((path) => path !== ".gitignore")) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), "# original rules\n");
    }
    writeFileSync(join(repo, "docs/unchanged.md"), "preserve unchanged baseline\n");
    mkdirSync(join(repo, "nested"));
    writeFileSync(join(repo, "nested/held.md"), "source\n");
  });
  const paths = ["docs/fix-0.md", "docs/fix-1.md", "docs/added.md"];
  const added = Buffer.from([0, 10, 128, 255, 13]);
  writeFileSync(join(f.repo, paths[2]!), added);
  f.git(f.repo, "add", "--", paths[2]!);
  for (const path of rules) {
    const rule = path === "docs/.gitignore" ? "!added.md\n" : "/docs/added.md\n";
    appendFileSync(
      join(f.repo, path),
      path === ".rule-config" ? "[core]\nexcludesFile = .active-patterns\n" : rule,
    );
    paths.push(path);
  }
  writeFileSync(join(f.repo, "nested/held.md"), "target\n");
  const baseline = f.advanceMain("upstream change");
  const args = f.manifest(baseline);
  const interrupted = f.run("prepare-baseline-refresh", args, failRestore(root, f.env));
  expect(interrupted.status, interrupted.stderr).not.toBe(0);
  const journal = f.readLocal("review-transition.json");
  const { source, target, mode } = JSON.parse(journal.toString()) as Record<string, string>;
  expect(mode).toBe("prep");
  const index = f.prepGit("rev-parse", "--path-format=absolute", "--git-path", "index");
  const leaf = (path: string) => join(f.worktree, path);
  const [missing, zero, addition] = paths.map(leaf) as [string, string, string];
  rmSync(missing);
  writeFileSync(zero, "");
  writeFileSync(addition, "");
  const bindingRef = "refs/openclaw/pr-workflow-bindings/42";
  const binding = f.prepGit("rev-parse", bindingRef);
  const rawIndex = readFileSync(index);
  const entries = paths.map((path, i) => ({
    path,
    workingEntry: i === 0 ? null : "100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  }));
  const plan = {
    version: 2,
    pr: 42,
    binding,
    head: source,
    headRef: "refs/heads/pr-42-prep",
    journalSha256: sha(journal),
    indexSha256: sha(rawIndex),
    reason: "Preserve selected incomplete fixture files",
    entries,
  };
  const select = (value: unknown) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const digest = sha(bytes);
    const path = join(root, "selected-plan.json");
    writeFileSync(path, bytes);
    return [path, "--plan-sha256", digest, "--confirmed-operator-recovery"];
  };
  // The synthetic official URL resolves only to this fixture's file remote.
  f.git(
    f.repo,
    "config",
    "url." + f.repo + "/.insteadOf",
    "https://github.com/openclaw/openclaw.git",
  );
  f.git(f.repo, "remote", "set-url", "origin", "https://github.com/openclaw/openclaw.git");
  f.git(f.repo, "fetch", "-q", "origin", "main");
  const selected = select(plan);
  const backup = f.local("review-transition-recovery." + selected[2]);
  const run = (options: NodeJS.ProcessEnv = {}, selection = selected) =>
    f.run("review-transition-recover", selection, { GIT_OPTIONAL_LOCKS: "0", ...options });
  const authority = () => {
    expect(f.prepGit("rev-parse", "HEAD")).toBe(source);
    expect(f.prepGit("symbolic-ref", "HEAD")).toBe(plan.headRef);
    expect(f.prepGit("rev-parse", bindingRef)).toBe(binding);
    expect(readFileSync(index)).toEqual(rawIndex);
    expect(f.readLocal("review-transition.json")).toEqual(journal);
  };
  return {
    f,
    missing,
    zero,
    addition,
    added,
    plan,
    select,
    run,
    backup,
    authority,
    target,
    index,
    rawIndex,
    journal,
    baseline,
  };
}

const fixture = reuseBaselineFixture(createFixture);

describe.skipIf(process.platform === "win32")("sealed preparation working-file recovery", () => {
  const withRules = reuseBaselineFixture((root) => createFixture(root, ruleFiles));
  it.each([
    ["root and nested rules", [".gitignore", "docs/.gitignore"]],
    ["nested rule alone", ["docs/.gitignore"]],
    ["configured excludes", [".saved-excludes"]],
    ["redirected excludes query", [".saved-excludes"]],
    ["active include", [".rule-config"]],
    ["redirected include query", [".rule-config"]],
    ["conditional include", [".rule-config"]],
    ["global config", [".rule-config"]],
    ["global config under a newline", [".rule-config"]],
    ["two default global files", [".rule-config"]],
    ["ambiguous default global files", []],
    ["XDG through symlink/..", ["settings/git/ignore"]],
    ["HOME through symlink/..", ["settings/.config/git/ignore"]],
    ["XDG default", ["settings/git/ignore"]],
    ["HOME default", ["settings/.config/git/ignore"]],
  ] as const)(
    "refuses %s before archiving or installing any selected path",
    (kind, selectedRules) => {
      const { f, missing, zero, addition, plan, select, run, authority } = withRules();
      const options: NodeJS.ProcessEnv = {};
      const settings = join(f.worktree, "settings");
      let configHome = settings;
      if (kind.endsWith("through symlink/..")) {
        const child = join(settings, "child");
        mkdirSync(child);
        const alias = join(f.root, "config-alias");
        symlinkSync(child, alias);
        configHome = alias + "/..";
      }
      if (kind.startsWith("redirected")) {
        options.GIT_CONFIG = join(f.root, "legacy-query-config");
        writeFileSync(options.GIT_CONFIG, readFileSync(join(f.repo, ".git/config")));
      }
      if (kind === "configured excludes" || kind === "redirected excludes query") {
        f.prepGit("config", "core.excludesFile", ".saved-excludes");
      } else if (
        ["active include", "conditional include", "redirected include query"].includes(kind)
      ) {
        const key =
          kind === "conditional include" ? "includeIf.onbranch:other.path" : "include.path";
        if (kind === "redirected include query") {
          options.HOME = f.worktree;
          f.prepGit("config", key, "~/.rule-config");
        } else {
          f.prepGit(
            "config",
            key,
            relative(join(f.repo, ".git"), join(f.worktree, ".rule-config")),
          );
        }
      } else if (kind === "global config") {
        options.GIT_CONFIG_GLOBAL = join(f.worktree, ".rule-config");
      } else if (kind === "global config under a newline") {
        const alias = join(f.root, "config\nparent");
        symlinkSync(f.worktree, alias);
        options.GIT_CONFIG_GLOBAL = join(alias, ".rule-config");
      } else if (kind.endsWith("default global files")) {
        const home = join(f.root, kind.startsWith("ambiguous") ? "config\nhome" : "config-home");
        options.HOME = home;
        options.XDG_CONFIG_HOME = join(home, ".config");
        options.GIT_CONFIG_GLOBAL = undefined;
        const xdg = join(options.XDG_CONFIG_HOME, "git");
        mkdirSync(xdg, { recursive: true });
        writeFileSync(join(home, ".gitconfig"), "");
        symlinkSync(join(f.worktree, ".rule-config"), join(xdg, "config"));
      } else if (kind.startsWith("XDG")) {
        options.XDG_CONFIG_HOME = configHome;
      } else if (kind.startsWith("HOME")) {
        options.XDG_CONFIG_HOME = "";
        options.HOME = configHome;
      }
      for (const path of selectedRules) {
        writeFileSync(join(f.worktree, path), "");
      }
      const paths = new Set<string>(selectedRules);
      const entries = plan.entries.filter(
        ({ path }) => !ruleFiles.includes(path) || paths.has(path),
      );
      const result = run(options, select({ ...plan, entries }));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        kind === "ambiguous default global files"
          ? "Cannot distinguish Git's default global configuration pathnames"
          : "Preparation recovery cannot select a Git ignore source: " + selectedRules[0],
      );
      authority();
      expect(existsSync(missing)).toBe(false);
      for (const path of [zero, addition, ...selectedRules.map((path) => join(f.worktree, path))]) {
        expect(readFileSync(path)).toHaveLength(0);
      }
      expect(
        readdirSync(f.local("")).some((name) => name.startsWith("review-transition-recovery.")),
      ).toBe(false);
    },
  );

  it.each(["default rules", "excludes below a regular file", "an unexpandable inactive include"])(
    "preserves preimages and completes bound preparation with %s",
    (where) => {
      const {
        f,
        missing,
        zero,
        addition,
        added,
        backup,
        authority,
        run,
        plan,
        target,
        rawIndex,
        journal,
        baseline,
      } = fixture();
      if (where === "excludes below a regular file") {
        f.prepGit("config", "core.excludesFile", join(zero, "ignore"));
      } else if (where === "an unexpandable inactive include") {
        f.prepGit(
          "config",
          "includeIf.onbranch:unrelated.path",
          "~openclaw-missing-user-fixture/settings",
        );
      }
      const ordinary = f.run("prepare-correction-review-init", [], { GIT_OPTIONAL_LOCKS: "0" });
      expect(ordinary.status).not.toBe(0);
      expect(ordinary.stderr).toMatch(/neither its journaled source nor target/u);
      const repaired = run();
      expect(repaired.status, repaired.stderr).toBe(0);
      authority();
      expect(readFileSync(missing, "utf8")).toBe("resolved against " + baseline + "\n");
      expect(readFileSync(zero)).toEqual(readFileSync(missing));
      expect(readFileSync(addition)).toEqual(added);
      expect(readdirSync(join(backup, "before")).toSorted()).toEqual(["1", "2"]);
      for (const name of ["1", "2"]) {
        expect(readFileSync(join(backup, "before", name))).toHaveLength(0);
      }
      expect(readFileSync(join(backup, "index.before"))).toEqual(rawIndex);
      expect(readFileSync(join(backup, "journal.before"))).toEqual(journal);
      const inode = lstatSync(missing).ino;
      const repeated = run();
      expect(repeated.status, repeated.stderr).toBe(0);
      expect(repeated.stdout).toContain("already_repaired");
      expect(repeated.stdout).toMatch(/"replaced"\s*:\s*0\b/u);
      expect(lstatSync(missing).ino).toBe(inode);
      const incomingReview = f.readLocal("review.json");
      const incomingReviewOid = f.prepGit("hash-object", "--no-filters", f.local("review.json"));
      expect(existsSync(f.local("correction-review.json"))).toBe(false);
      f.pass("prepare-correction-review-init");
      expect(f.prepGit("symbolic-ref", "HEAD")).toBe(plan.headRef);
      expect(f.prepGit("rev-parse", "HEAD")).toBe(target);
      expect(f.prepGit("write-tree")).toBe(f.prepGit("rev-parse", target + "^{tree}"));
      expect(f.prepGit("status", "--porcelain")).toBe("");
      expect(f.prepGit("rev-parse", "refs/openclaw/pr-workflow-bindings/42")).toBe(plan.binding);
      expect(existsSync(f.local("review-transition.json"))).toBe(false);
      const signedBindingOid = f.prepGit(
        "show",
        "-s",
        "--format=%(trailers:key=Baseline-Refresh,valueonly)",
        target,
      );
      expect(f.prepGit("hash-object", "--no-filters", f.local("prepare-baseline.json"))).toBe(
        signedBindingOid,
      );
      expect(f.readLocal("review.json")).toEqual(incomingReview);
      expect(f.readLocal("correction-incoming-review.json")).toEqual(incomingReview);
      expect(JSON.parse(f.readLocal("correction-review.json").toString())).toMatchObject({
        pr: { number: 42, headSha: target },
        recommendation: "NEEDS WORK",
        tests: { result: "not_run" },
        correction: {
          incomingHeadSha: f.incoming,
          incomingReviewJsonOid: incomingReviewOid,
          resolvedFindings: [{ id: "I1", resolution: "" }],
        },
      });
    },
  );

  it.each([
    ["last preimage", "Selected empty file was replaced or edited: docs/added.md"],
    ["endpoint already present", "Selected empty file was replaced or edited: docs/added.md"],
    ["redirected parent", "Missing or redirected recovery directory: docs"],
    ["signed binding", "Retained baseline binding differs from the signed candidate."],
    ["index", "Selected preparation journal or index differs."],
    ["duplicate", "Duplicate or aliased recovery path."],
  ])("refuses %s before publishing a backup or modifying the first file", (fault, reason) => {
    const { f, zero, missing, addition, added, plan, select, run } = fixture();
    let selection;
    if (fault === "last preimage") {
      writeFileSync(addition, "newer edit");
    }
    if (fault === "endpoint already present") {
      writeFileSync(addition, added);
    }
    if (fault === "redirected parent") {
      renameSync(join(f.worktree, "docs"), join(f.root, "outside"));
      symlinkSync(join(f.root, "outside"), join(f.worktree, "docs"));
    }
    if (fault === "signed binding") {
      const journal = JSON.parse(f.readLocal("review-transition.json").toString());
      journal.binding = Buffer.from("{}").toString("base64");
      f.writeLocal("review-transition.json", JSON.stringify(journal));
      selection = select({ ...plan, journalSha256: sha(f.readLocal("review-transition.json")) });
    }
    if (fault === "index") {
      f.prepGit("update-index", "--assume-unchanged", "docs/fix-1.md");
    }
    if (fault === "duplicate") {
      selection = select({ ...plan, entries: [...plan.entries, plan.entries[0]] });
    }
    const result = run({}, selection);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain(reason);
    expect(
      readdirSync(f.local("")).some((name) => name.startsWith("review-transition-recovery.")),
    ).toBe(false);
    expect(existsSync(missing)).toBe(false);
    expect(readFileSync(zero)).toHaveLength(0);
    if (fault === "last preimage") {
      expect(readFileSync(addition, "utf8")).toBe("newer edit");
    }
  });

  it.each(["missing", "empty"])(
    "rejects a %s file outside the journal delta before touching earlier files",
    (kind) => {
      const { f, plan, select, run, missing, zero, authority } = fixture();
      const path = "docs/unchanged.md";
      const file = join(f.worktree, path);
      const { source, target } = JSON.parse(f.readLocal("review-transition.json").toString());
      expect(f.prepGit("rev-parse", source + ":" + path)).toBe(
        f.prepGit("rev-parse", target + ":" + path),
      );
      if (kind === "missing") {
        rmSync(file);
      } else {
        writeFileSync(file, "");
      }
      const selection = select({
        ...plan,
        entries: [
          ...plan.entries,
          {
            path,
            workingEntry:
              kind === "missing" ? null : "100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
          },
        ],
      });
      const result = run({}, selection);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("outside the journaled regular-file delta");
      expect(existsSync(missing)).toBe(false);
      expect(readFileSync(zero)).toHaveLength(0);
      expect(existsSync(file)).toBe(kind === "empty");
      expect(
        readdirSync(f.local("")).some((name) => name.startsWith("review-transition-recovery.")),
      ).toBe(false);
      authority();
    },
  );

  it("protects an ignored target addition before publishing the backup or replacing any file", () => {
    const { f, missing, zero, addition, run, authority } = fixture();
    const exclude = f.prepGit("rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
    appendFileSync(exclude, "\n/docs/added.md\n");
    expect(
      f.prepGit("ls-files", "--others", "--ignored", "--exclude-standard", "--", "docs/added.md"),
    ).toBe("docs/added.md");
    const refused = run();
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(
      "Selected ignored file would block preparation replay: docs/added.md",
    );
    expect(
      readdirSync(f.local("")).some((name) => name.startsWith("review-transition-recovery.")),
    ).toBe(false);
    expect(existsSync(missing)).toBe(false);
    expect(readFileSync(zero)).toHaveLength(0);
    expect(readFileSync(addition)).toHaveLength(0);
    authority();
  });

  it.each([
    ["ENOSPC", "ready"],
    ["ENOSPC", "blocked"],
    ["EACCES", "blocked"],
    ["EDQUOT", "blocked"],
  ])("reports the original %s link error and its %s retry state", (code, state) => {
    const { f, missing, zero, addition, added, run, backup, authority } = fixture();
    const fault = join(f.root, "link-full.cjs");
    writeFileSync(
      fault,
      `const fs = require("node:fs");
const link = fs.linkSync;
fs.linkSync = function(path, dest) {
  if (String(path).endsWith("/target/0")) {
    const code = process.env.PR_TEST_LINK_ERRNO;
    throw Object.assign(new Error("fixture link " + code), { code, syscall: "link", path, dest });
  }
  return link.call(this, path, dest);
};
const rename = fs.renameSync;
fs.renameSync = function(path, dest) {
  if (
    process.env.PR_TEST_FAIL_REARM === "1" &&
    String(path).endsWith("/target/0") &&
    String(dest).endsWith("/target/0.ready")
  ) {
    throw new Error("fixture rearm failed");
  }
  return rename.call(this, path, dest);
};
`,
    );
    const stopped = run({
      NODE_OPTIONS: "--require=" + JSON.stringify(fault),
      PR_TEST_LINK_ERRNO: code,
      PR_TEST_FAIL_REARM: code === "ENOSPC" && state === "blocked" ? "1" : "0",
    });
    expect(stopped.status).not.toBe(0);
    expect(stopped.stderr).toContain("fixture link " + code);
    expect(existsSync(missing)).toBe(false);
    expect(readFileSync(zero)).toHaveLength(0);
    expect(readFileSync(addition)).toHaveLength(0);
    const ready = join(backup, "target/0.ready");
    const attempted = join(backup, "target/0");
    authority();
    if (state === "blocked") {
      expect(stopped.stderr.split("\n")).toContain(
        "Recovery could not confirm a safe retry. Preserve the checkout and inspect the retained backup at " +
          realpathSync(backup),
      );
      expect(stopped.stderr).not.toContain("repeat the same sealed plan");
      expect(existsSync(ready)).toBe(false);
      const inode = lstatSync(attempted).ino;
      const refused = run();
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(
        "Interrupted link has no matching destination: docs/fix-0.md",
      );
      expect(lstatSync(attempted).ino).toBe(inode);
      expect(existsSync(missing)).toBe(false);
      expect(readFileSync(zero)).toHaveLength(0);
      expect(readFileSync(addition)).toHaveLength(0);
      authority();
      return;
    }
    expect(stopped.stderr).toContain("Free space, then repeat the same sealed plan.");
    expect(existsSync(attempted)).toBe(false);
    const inode = lstatSync(ready).ino;
    const retry = run();
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain('"replaced":3');
    expect(lstatSync(missing).ino).toBe(inode);
    expect(readFileSync(addition)).toEqual(added);
    const repeated = run();
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(repeated.stdout).toContain('"replaced":0');
    authority();
  });

  it.each(["before link", "after deletion"])(
    "preserves an absent destination on retry %s",
    (phase) => {
      const { f, missing, zero, addition, run, backup, authority } = fixture();
      const fault = join(f.root, "stop-link.cjs");
      const injected =
        phase === "before link"
          ? 'const link = fs.linkSync; fs.linkSync = function(src,dst){if(String(src).endsWith("/target/0"))throw Error("fixture link boundary");return link.call(this,src,dst)}'
          : 'const unlink = fs.unlinkSync; fs.unlinkSync = function(path){if(String(path).endsWith("/target/0"))throw Error("fixture link boundary");return unlink.call(this,path)}';
      writeFileSync(fault, 'const fs = require("node:fs"); ' + injected);
      const stopped = run({ NODE_OPTIONS: "--require=" + JSON.stringify(fault) });
      expect(stopped.status).not.toBe(0);
      expect(stopped.stderr).toContain("fixture link boundary");
      const staged = join(backup, "target/0");
      const inode = lstatSync(staged).ino;
      if (phase === "after deletion") {
        expect(lstatSync(missing).ino).toBe(inode);
        rmSync(missing);
      }
      expect(existsSync(missing)).toBe(false);
      const refused = run();
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(
        "Interrupted link has no matching destination: docs/fix-0.md",
      );
      expect(existsSync(missing)).toBe(false);
      expect(lstatSync(staged).ino).toBe(inode);
      expect(readFileSync(zero)).toHaveLength(0);
      expect(readFileSync(addition)).toHaveLength(0);
      authority();
    },
  );

  it("refuses a substituted real parent on retry even when its selected leaf is still missing", () => {
    const { f, plan, select, run, zero, authority } = fixture();
    const parent = join(f.worktree, "nested");
    rmSync(join(parent, "held.md"));
    const selection = select({
      ...plan,
      entries: [...plan.entries, { path: "nested/held.md", workingEntry: null }],
    });
    const fault = join(f.root, "interrupt-prefix.cjs");
    writeFileSync(
      fault,
      'const fs = require("node:fs"); const unlink = fs.unlinkSync; fs.unlinkSync = function(path) { if (String(path).endsWith("/target/0")) throw Error("fixture prefix installed"); return unlink.call(this,path); };',
    );
    const stopped = run({ NODE_OPTIONS: "--require=" + JSON.stringify(fault) }, selection);
    expect(stopped.stderr).toContain("fixture prefix installed");
    renameSync(parent, parent + ".old");
    mkdirSync(parent);
    const refused = run({}, selection);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("Selected preparation directory changed: nested");
    expect(existsSync(join(parent, "held.md"))).toBe(false);
    expect(readFileSync(zero)).toHaveLength(0);
    authority();
  });

  it.each(["link", "rename"])(
    "resumes after an interrupted %s only with the exact backup and remaining preimages",
    (phase) => {
      const { f, zero, missing, addition, added, backup, authority, run } = fixture();
      const fault = join(f.root, "interrupt.cjs");
      const injected =
        phase === "link"
          ? 'const original = fs.unlinkSync; fs.unlinkSync = function(path) { if (String(path).endsWith("/target/0")) throw Error("fixture interrupted after link"); return original.call(this,path); };'
          : 'const original = fs.renameSync; fs.renameSync = function(src,dst) { original.call(this,src,dst); if (String(src).endsWith("/target/1")) throw Error("fixture interrupted after rename"); };';
      writeFileSync(fault, 'const fs = require("node:fs"); ' + injected);
      const stopped = run({ NODE_OPTIONS: "--require=" + JSON.stringify(fault) });
      expect(stopped.status).not.toBe(0);
      expect(stopped.stderr).toContain("fixture interrupted after " + phase);
      authority();
      const inode = lstatSync(missing).ino;
      if (phase === "link") {
        expect(lstatSync(join(backup, "target/0")).ino).toBe(inode);
        expect(readFileSync(zero)).toHaveLength(0);
        const saved = join(backup, "before/1");
        expect(lstatSync(saved).ino).not.toBe(lstatSync(zero).ino);
        writeFileSync(zero, "new in-place edit");
        expect(run().stderr).toContain("Selected preimage or replacement differs: docs/fix-1.md");
        expect(readFileSync(zero, "utf8")).toBe("new in-place edit");
        expect(readFileSync(saved)).toHaveLength(0);
        writeFileSync(zero, "");
      } else {
        expect(existsSync(join(backup, "target/0"))).toBe(false);
        expect(readFileSync(zero)).toEqual(readFileSync(missing));
      }
      writeFileSync(join(backup, "index.before"), "damaged copy");
      expect(run().stderr).toContain("Retained preparation backup differs");
      writeFileSync(
        join(backup, "index.before"),
        readFileSync(f.prepGit("rev-parse", "--path-format=absolute", "--git-path", "index")),
      );
      renameSync(addition, addition + ".old");
      writeFileSync(addition, "operator edit");
      expect(run().stderr).toContain("preimage or replacement differs");
      expect(readFileSync(addition, "utf8")).toBe("operator edit");
      renameSync(addition + ".old", addition);
      const done = run();
      expect(done.status, done.stderr).toBe(0);
      expect(done.stdout).toContain('"replaced":' + (phase === "link" ? 2 : 1));
      expect(lstatSync(missing).ino).toBe(inode);
      expect(readFileSync(addition)).toEqual(added);
      authority();
    },
  );
});
