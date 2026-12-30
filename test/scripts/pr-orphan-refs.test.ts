import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect } from "vitest";
import { createCommandTest, type CommandFixture } from "../helpers/command-fixture.js";
import {
  copyPrRoutingWrapperSources,
  createIndependentPrFixtureEnv,
  linkPrWrapperDependencies,
} from "./pr-wrapper.test-support.js";

const it = createCommandTest().extend<{ f: ReturnType<typeof fixture> }>({
  f: async ({ command }, use) => {
    await command.lifetime.run(async () => use(fixture(command)));
  },
});
const describePosix = process.platform === "win32" ? describe.skip : describe;

function fixture(command: CommandFixture) {
  const root = realpathSync(command.createTempDir("pr-orphan-refs-"));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const home = join(root, "home");
  for (const dir of [repo, bin, home]) {
    mkdirSync(dir);
  }
  copyPrRoutingWrapperSources(repo);
  const stateFile = join(root, "remote.json");
  const env = {
    ...createIndependentPrFixtureEnv(),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: home,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS:
      "'core.hooksPath=/dev/null' 'commit.gpgSign=false' 'gc.auto=0' 'maintenance.auto=false'",
    GH_REPO: "https://github.com/fixture/repo",
    OPENCLAW_GH_BIN: join(bin, "gh"),
    ORPHAN_FIXTURE_STATE: stateFile,
  };
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    expect(result.status, `git ${args.join(" ")}\n${result.stdout}${result.stderr}`).toBe(0);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Orphan Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, ".gitignore"), ".worktrees/\n.local/\nnode_modules/\n");
  git("add", ".");
  git("commit", "-qm", "test: trusted wrapper");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "pr-42");
  writeFileSync(join(repo, "result.txt"), "merged change\n");
  git("add", "result.txt");
  git("commit", "-qm", "test: source");
  const head = git("rev-parse", "HEAD");
  git("branch", "pr-42-prep");
  git("branch", "temp/pr-42", base);
  git("checkout", "-q", "main");
  git("merge", "--squash", "pr-42");
  git("commit", "-qm", "test: landed");
  const landed = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/fixture/repo.git");
  git("update-ref", "refs/remotes/origin/main", landed);
  git("branch", "pr-43", head);
  const outcomeRef = "refs/openclaw/pr-merge-outcomes/42";
  const bindingRef = "refs/openclaw/pr-workflow-bindings/42";
  git("update-ref", bindingRef, base);
  const record = {
    version: 1,
    repo: {
      id: "fixture-repository",
      nameWithOwner: "fixture/repo",
      url: "https://github.com/fixture/repo",
    },
    pr: 42,
    prId: "fixture-pr",
    base: "main",
    head,
    main: base,
    attempt: "11111111-1111-4111-8111-111111111111",
    method: "squash",
    route: "auto",
    phase: "merged",
    accepted: true,
    landed,
  };
  const writeOutcome = (changes: Record<string, unknown> = {}, retain = true) => {
    const file = join(root, "outcome.json");
    writeFileSync(file, JSON.stringify({ ...record, ...changes }));
    const blob = git("hash-object", "-w", file);
    const tree = spawnSync("git", ["mktree"], {
      cwd: repo,
      env,
      input: `100644 blob ${blob}\toutcome.json\n`,
      encoding: "utf8",
    });
    expect(tree.status, tree.stderr).toBe(0);
    const oid = git(
      "commit-tree",
      tree.stdout.trim(),
      ...(retain ? ["-p", base, "-p", head, "-p", landed] : []),
      "-m",
      "test: outcome",
    );
    git("update-ref", outcomeRef, oid);
    return oid;
  };
  const outcome = writeOutcome();
  const state = { head, landed, state: "MERGED", id: "fixture-pr" };
  const save = () => writeFileSync(stateFile, JSON.stringify(state));
  save();
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(process.env.ORPHAN_FIXTURE_STATE, "utf8"));
const args = process.argv.slice(2);
const repo = { id:42,node_id:"fixture-repository",full_name:"fixture/repo",html_url:"https://github.com/fixture/repo" };
if (args[0] === "browse") { console.log(repo.html_url); process.exit(0); }
if (args.join(" ") === "api user --include") { console.log('HTTP/2.0 200 OK\\n\\n{"login":"fixture"}'); process.exit(0); }
if (args[1] === "graphql") {
 if (args.includes("--include")) process.stdout.write("HTTP/2.0 200 OK\\n\\n");
 console.log(JSON.stringify({data:{repository:{id:repo.node_id,databaseId:repo.id,url:repo.html_url,nameWithOwner:repo.full_name,ref:{target:{oid:s.landed}},pullRequest:{id:s.id,number:42,url:repo.html_url+"/pull/42",state:s.state,headRefOid:s.head,baseRefName:"main",isDraft:false,mergeCommit:s.state === "MERGED" ? {oid:s.landed} : null,autoMergeRequest:null,isInMergeQueue:false,isMergeQueueEnabled:false,mergeable:"MERGEABLE",mergeStateStatus:"CLEAN"}}} })); process.exit(0);
}
const endpoint = args.find(arg => arg.startsWith("repos/"));
if (endpoint === "repos/fixture/repo") { console.log(JSON.stringify(repo)); process.exit(0); }
if (endpoint === "repos/fixture/repo/pulls/42") {
  console.log(JSON.stringify({number:42,node_id:s.id,title:"Merged task",state:s.state === "MERGED" ? "closed" : "open",merged:s.state === "MERGED",merged_at:s.state === "MERGED" ? "2026-12-01T00:00:00Z" : null,merge_commit_sha:s.landed,html_url:repo.html_url+"/pull/42",base:{ref:"main",sha:s.landed,repo},head:{ref:"fix/task",sha:s.head,repo}})); process.exit(0);
}
throw Error("Unexpected GitHub call: " + args.join(" "));
`,
    { mode: 0o755 },
  );
  linkPrWrapperDependencies(repo);
  const selections = [
    `refs/heads/pr-42=${head}`,
    `refs/heads/pr-42-prep=${head}`,
    `refs/heads/temp/pr-42=${base}`,
  ];
  const args = [
    "gc",
    "--pr",
    "42",
    "--orphan-refs",
    "--expected-outcome",
    outcome,
    ...selections.flatMap((ref) => ["--expected-ref", ref]),
  ];
  const run = async (extra: string[] = [], overrides: NodeJS.ProcessEnv = {}, selected = args) => {
    const result = await command.run(join(repo, "scripts/pr"), [...selected, ...extra], {
      cwd: repo,
      env: { ...env, ...overrides },
    });
    return { ...result, output: result.stdout + result.stderr };
  };
  const refs = () => git("for-each-ref", "--format=%(refname) %(objectname) %(symref)");
  const preserved = () => {
    expect(git("rev-parse", outcomeRef)).toBe(outcome);
    expect(git("rev-parse", bindingRef)).toBe(base);
    expect(git("rev-parse", "pr-43")).toBe(head);
    expect(existsSync(join(repo, ".worktrees/pr-42"))).toBe(false);
  };
  return {
    root,
    repo,
    bin,
    env,
    git,
    base,
    head,
    landed,
    outcome,
    outcomeRef,
    args,
    state,
    save,
    writeOutcome,
    run,
    refs,
    preserved,
  };
}

describePosix("scripts/pr orphan-ref recovery", () => {
  it.for(["replacement", "legacy-graft"])(
    "refuses retention supplied only by %s history",
    async (kind, { f }) => {
      const unretained = f.git(
        "commit-tree",
        f.git("rev-parse", `${f.head}^{tree}`),
        "-m",
        "test: unretained tip",
      );
      f.git("update-ref", "refs/heads/temp/pr-42", unretained);
      if (kind === "replacement") {
        f.git("replace", "--graft", f.head, f.base, unretained);
      } else {
        writeFileSync(join(f.repo, ".git/info/grafts"), `${f.head} ${f.base} ${unretained}\n`);
        f.git("config", "advice.graftFileDeprecated", "false");
      }
      f.git("merge-base", "--is-ancestor", unretained, f.outcome);
      const before = f.refs();
      const result = await f.run(
        [],
        {},
        f.args.map((arg) =>
          arg.startsWith("refs/heads/temp/pr-42=") ? `refs/heads/temp/pr-42=${unretained}` : arg,
        ),
      );
      expect(result.status, result.output).not.toBe(0);
      expect(f.refs()).toBe(before);
    },
  );

  it("ignores large unrelated configuration values during branch inspection", async ({ f }) => {
    const config = join(f.repo, ".git/config");
    writeFileSync(
      config,
      readFileSync(config, "utf8") + `\n[unrelated]\nlarge = ${"x".repeat(1_100_000)}\n`,
    );
    const result = await f.run();
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("removed refs/heads/pr-42");
    f.preserved();
  });

  it("preserves a configured dotted sibling while removing the exact selections", async ({ f }) => {
    f.git("branch", "pr-42.backup", f.head);
    f.git("config", "branch.pr-42.backup.remote", "origin");
    const config = readFileSync(join(f.repo, ".git/config"), "utf8");
    const result = await f.run();
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("removed refs/heads/pr-42");
    expect(f.git("rev-parse", "pr-42.backup")).toBe(f.head);
    expect(readFileSync(join(f.repo, ".git/config"), "utf8")).toBe(config);
    f.preserved();
  });

  it("reports uncertainty when Git commits but its acknowledgment is lost", async ({ f }) => {
    const shim = join(f.bin, "selected-git");
    writeFileSync(
      shim,
      `#!${process.execPath}
const cp=require("node:child_process"),rl=require("node:readline");
const args=process.argv.slice(2);
const transaction=args.includes("--stdin") && args.includes("update-ref");
const child=cp.spawn("git",args,{stdio:transaction ? ["pipe","pipe","inherit"] : "inherit"});
if(transaction) {
 process.stdin.pipe(child.stdin);
 rl.createInterface({input:child.stdout}).on("line",line=>{
  if(line !== "commit: ok") console.log(line);
  else { process.stdin.unpipe(child.stdin); child.stdin.end(); }
 });
}
child.on("close",code=>process.exit(code ?? 1));
`,
      { mode: 0o755 },
    );
    const result = await f.run([], { OPENCLAW_PR_GIT: shim });
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain("Orphan-ref outcome is uncertain; inspect the selected refs");
    expect(result.output).not.toContain("Preserving orphan refs");
    for (const ref of ["pr-42", "pr-42-prep", "temp/pr-42"]) {
      expect(f.refs()).not.toContain(`refs/heads/${ref} `);
    }
    f.preserved();
  });

  it.for(["rebase", "bisect", "update-refs"])(
    "preserves branches reserved by a detached %s operation",
    async (operation, { f }) => {
      const other = join(f.repo, ".worktrees/other");
      const branch = operation === "update-refs" ? "in-progress" : "pr-42-prep";
      if (operation === "update-refs") {
        f.git("branch", branch, f.head);
      }
      f.git("worktree", "add", other, branch);
      if (operation === "bisect") {
        const bad = f.git(
          "commit-tree",
          f.git("rev-parse", `${f.head}^{tree}`),
          "-p",
          f.head,
          "-m",
          "test: bad endpoint",
        );
        f.git("-C", other, "bisect", "start", bad, f.base);
      } else {
        const editor = join(f.bin, "edit-first");
        writeFileSync(
          editor,
          `#!${process.execPath}
const fs=require("node:fs"); const file=process.argv[2];
fs.writeFileSync(file,fs.readFileSync(file,"utf8").replace(/^pick /m,"edit "));
`,
          { mode: 0o755 },
        );
        f.git(
          "-C",
          other,
          "-c",
          `sequence.editor=${editor}`,
          "rebase",
          "-i",
          ...(operation === "update-refs" ? ["--update-refs"] : []),
          "HEAD~1",
        );
        if (operation === "update-refs") {
          const admin = f.git("-C", other, "rev-parse", "--absolute-git-dir");
          expect(readFileSync(join(admin, "rebase-merge/update-refs"), "utf8")).toContain(
            "refs/heads/pr-42-prep",
          );
        }
      }
      const detached = spawnSync("git", ["-C", other, "symbolic-ref", "-q", "HEAD"], {
        env: f.env,
      });
      expect(detached.status).toBe(1);
      const native = spawnSync("git", ["branch", "-d", "pr-42-prep"], {
        cwd: f.repo,
        env: f.env,
        encoding: "utf8",
      });
      expect(native.status, native.stderr).not.toBe(0);
      expect(native.stderr).toContain("used by worktree");
      const before = f.refs();
      const result = await f.run();
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toContain("selected branch or native checkout is registered");
      expect(f.refs()).toBe(before);
    },
  );

  it.for([
    "receipt",
    "configuration",
    "linked-configuration",
    "checkout",
    "operation",
    "rebase",
    "graft",
  ])("aborts all prepared deletions when %s changes", async (fault, { f }) => {
    const hooks = join(f.root, "hooks");
    mkdirSync(hooks);
    const other = join(f.repo, ".worktrees/other");
    if (fault === "linked-configuration") {
      f.git("worktree", "add", other, "pr-43");
      f.git("config", "extensions.worktreeConfig", "true");
    }
    const action =
      fault === "graft"
        ? `fs.writeFileSync(${JSON.stringify(join(f.repo, ".git/info/grafts"))}, "");`
        : fault === "rebase"
          ? `fs.mkdirSync(${JSON.stringify(join(f.repo, ".git/rebase-merge"))}); fs.writeFileSync(${JSON.stringify(join(f.repo, ".git/rebase-merge/head-name"))}, "refs/heads/pr-42-prep\\n");`
          : fault === "receipt"
            ? `git("update-ref", ${JSON.stringify(f.outcomeRef)}, ${JSON.stringify(f.base)});`
            : fault === "configuration"
              ? 'git("config", "branch.temp/pr-42.description", "new owner");'
              : fault === "linked-configuration"
                ? `git("-C", ${JSON.stringify(other)}, "config", "--worktree", "branch.temp/pr-42.description", "new owner");`
                : fault === "operation"
                  ? `git("update-ref", "refs/openclaw/pr-operation-locks/42", ${JSON.stringify(f.base)});`
                  : `fs.mkdirSync(${JSON.stringify(join(f.repo, ".worktrees/pr-42"))}, {recursive:true});`;
    writeFileSync(
      join(hooks, "reference-transaction"),
      `#!${process.execPath}
const fs=require("node:fs"),cp=require("node:child_process");
const input=fs.readFileSync(0,"utf8");
const git=(...args)=>cp.execFileSync("git",args,{stdio:"pipe"});
if(process.argv[2] === "prepared" && input.includes(" refs/heads/temp/pr-42\\n")) { ${action} }
`,
      { mode: 0o755 },
    );
    const before = f.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
    const result = await f.run([], {
      GIT_CONFIG_PARAMETERS: `'core.hooksPath=${hooks}' 'commit.gpgSign=false' 'gc.auto=0' 'maintenance.auto=false'`,
    });
    expect(result.status, result.output).not.toBe(0);
    expect(f.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")).toBe(before);
    expect(result.output).toContain("Preserving orphan refs:");
  });

  it("locks already-absent selections against concurrent recreation", async ({ f }) => {
    f.git("update-ref", "-d", "refs/heads/temp/pr-42", f.base);
    const hooks = join(f.root, "hooks");
    mkdirSync(hooks);
    const resultFile = join(f.root, "recreation.json");
    writeFileSync(
      join(hooks, "reference-transaction"),
      `#!${process.execPath}
const fs=require("node:fs"),cp=require("node:child_process");
const input=fs.readFileSync(0,"utf8");
if(process.argv[2] === "prepared" && input.includes(" refs/heads/pr-42\\n")) {
 const result=cp.spawnSync("git",["update-ref","refs/heads/temp/pr-42",${JSON.stringify(f.base)}],{encoding:"utf8"});
 fs.writeFileSync(${JSON.stringify(resultFile)},JSON.stringify({status:result.status,stderr:result.stderr}));
}
`,
      { mode: 0o755 },
    );
    const result = await f.run([], {
      GIT_CONFIG_PARAMETERS: `'core.hooksPath=${hooks}' 'commit.gpgSign=false' 'gc.auto=0' 'maintenance.auto=false'`,
    });
    expect(result.status, result.output).toBe(0);
    expect(JSON.parse(readFileSync(resultFile, "utf8"))).toMatchObject({ status: 128 });
    expect(result.output).toContain("already absent refs/heads/temp/pr-42");
    f.preserved();
  });

  it.for([
    "changed",
    "symbolic",
    "dangling-symbolic",
    "configured",
    "linked-config",
    "inherited-git-dir",
    "inherited-git-config",
    "empty-git-config",
    "checked-out",
    "damaged-admin",
    "present",
    "symlink",
  ])("prevalidates every ref and preserves the whole set for %s", async (fault, { f }) => {
    const ref = "refs/heads/temp/pr-42";
    if (fault === "changed") {
      f.git("update-ref", ref, f.head);
    }
    if (fault === "symbolic") {
      f.git("symbolic-ref", ref, "refs/heads/pr-43");
    }
    if (fault === "dangling-symbolic") {
      f.git("symbolic-ref", ref, "refs/heads/missing");
    }
    if (fault === "configured") {
      f.git("config", "branch.temp/pr-42.description", "owner notes");
    }
    if (
      ["linked-config", "inherited-git-dir", "inherited-git-config", "empty-git-config"].includes(
        fault,
      )
    ) {
      const other = join(f.repo, ".worktrees/other");
      f.git("worktree", "add", other, "pr-43");
      f.git("config", "extensions.worktreeConfig", "true");
      f.git("-C", other, "config", "--worktree", "branch.temp/pr-42.description", "owner notes");
      expect(f.git("config", "--list")).not.toContain("branch.temp/pr-42.description");
    }
    if (fault === "checked-out") {
      f.git("worktree", "add", join(f.repo, ".worktrees/other"), "temp/pr-42");
    }
    if (fault === "damaged-admin") {
      mkdirSync(join(f.repo, ".git/worktrees/damaged"), { recursive: true });
    }
    if (fault === "present" || fault === "symlink") {
      mkdirSync(join(f.repo, ".worktrees"), { recursive: true });
      if (fault === "present") {
        mkdirSync(join(f.repo, ".worktrees/pr-42"));
      } else {
        symlinkSync("missing", join(f.repo, ".worktrees/pr-42"));
      }
    }
    const before = f.refs();
    const result = await f.run(
      [],
      fault === "inherited-git-dir"
        ? { GIT_DIR: join(f.repo, ".git") }
        : fault === "inherited-git-config"
          ? { GIT_CONFIG: join(f.repo, ".git/config") }
          : fault === "empty-git-config"
            ? { GIT_CONFIG: "" }
            : {},
    );
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).not.toContain("removed refs/heads/");
    expect(f.refs()).toBe(before);
  });

  it.for([
    "stale",
    "intent",
    "commenting",
    "unaccepted",
    "retention",
    "unretained",
    "malformed",
    "unmerged",
    "identity",
  ])("refuses %s receipt or remote proof", async (fault, { f }) => {
    let outcome = f.outcome;
    if (fault === "stale") {
      f.writeOutcome({ phase: "commented" });
    }
    if (fault === "intent") {
      outcome = f.writeOutcome({ phase: "intent", landed: null });
    }
    if (fault === "commenting") {
      outcome = f.writeOutcome({ phase: "commenting" });
    }
    if (fault === "unaccepted") {
      outcome = f.writeOutcome({ accepted: false });
    }
    if (fault === "retention") {
      outcome = f.writeOutcome({
        version: 2,
        route: "immediate",
        phase: "intent",
        accepted: false,
        landed: null,
        localHead: f.head,
        previous: null,
        retention: {
          nativeHead: f.head,
          nativeTree: f.git("rev-parse", `${f.head}^{tree}`),
          nativeIdentity: "1:2",
          binding: { ref: "refs/openclaw/pr-workflow-bindings/42", oid: f.base },
          localRefs: { "pr-42": f.head, "pr-42-prep": f.head, "temp/pr-42": f.base },
          remote: {
            head: f.head,
            ref: "refs/heads/fix/task",
            repository: {
              id: "fixture-repository",
              nameWithOwner: "fixture/repo",
              url: "https://github.com/fixture/repo",
            },
            protection: { kind: "auto-delete-disabled" },
          },
        },
      });
    }
    if (fault === "unretained") {
      outcome = f.writeOutcome({}, false);
    }
    if (fault === "malformed") {
      const file = join(f.root, "invalid");
      writeFileSync(file, "invalid");
      outcome = f.git("hash-object", "-w", file);
      f.git("update-ref", f.outcomeRef, outcome);
    }
    if (fault === "unmerged") {
      f.state.state = "OPEN";
    }
    if (fault === "identity") {
      f.state.id = "another-pr";
    }
    f.save();
    const before = f.refs();
    const result = await f.run(
      [],
      {},
      f.args.map((arg) => (arg === f.outcome ? outcome : arg)),
    );
    expect(result.status, result.output).not.toBe(0);
    expect(f.refs()).toBe(before);
  });

  it("refuses an indeterminate operation lock without changing it, even in dry-run", async ({
    f,
  }) => {
    const lock = "refs/openclaw/pr-operation-locks/42";
    f.git("update-ref", lock, f.base);
    const before = f.refs();
    for (const extra of [["--dry-run"], []]) {
      const result = await f.run(extra);
      expect(result.status, result.output).not.toBe(0);
      expect(f.refs()).toBe(before);
    }
  });

  it("preserves an active operation owned by another live process", async ({ f }) => {
    const ps = (fields: string) => {
      const result = spawnSync("ps", ["-o", fields, "-p", String(process.pid)], {
        encoding: "utf8",
        env: { ...process.env, TZ: "UTC0", LC_ALL: "C" },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim().replace(/\s+/g, " ");
    };
    const file = join(f.root, "active-lock");
    writeFileSync(
      file,
      `version=3\nstate=active\npgid=${ps("pgid=")}\nsupervisor_pid=${process.pid}\nsupervisor_birth=${ps("lstart=")}\ntoken=11111111-1111-4111-8111-111111111111\n`,
    );
    f.git("update-ref", "refs/openclaw/pr-operation-locks/42", f.git("hash-object", "-w", file));
    const before = f.refs();
    const result = await f.run();
    expect(result.status, result.output).not.toBe(0);
    expect(f.refs()).toBe(before);
  });

  it("refuses a dangling symbolic operation lock in dry-run", async ({ f }) => {
    const ref = "refs/openclaw/pr-operation-locks/42";
    f.git("symbolic-ref", ref, "refs/openclaw/missing-lock");
    const before = f.refs();
    const result = await f.run(["--dry-run"]);
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain("symbolic or unreadable ref");
    expect(f.git("symbolic-ref", ref)).toBe("refs/openclaw/missing-lock");
    expect(f.refs()).toBe(before);
  });

  it("atomically rejects an OID change between inspection and ref preparation", async ({ f }) => {
    const shim = join(f.bin, "selected-git");
    writeFileSync(
      shim,
      `#!/bin/sh
case " $* " in
 *" update-ref --no-deref --stdin "*) git -C "$ORPHAN_FIXTURE_REPO" update-ref refs/heads/temp/pr-42 "$ORPHAN_FIXTURE_HEAD" ;;
esac
exec git "$@"
`,
      { mode: 0o755 },
    );
    const result = await f.run([], {
      OPENCLAW_PR_GIT: shim,
      ORPHAN_FIXTURE_REPO: f.repo,
      ORPHAN_FIXTURE_HEAD: f.head,
    });
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain("atomic ref transaction");
    for (const branch of ["pr-42", "pr-42-prep", "temp/pr-42"]) {
      expect(f.git("rev-parse", branch)).toBe(f.head);
    }
    f.preserved();
  });

  it("rejects incomplete, foreign, duplicate and mixed selections", async ({ f }) => {
    const before = f.refs();
    for (const args of [
      f.args.filter((arg) => arg !== "--orphan-refs"),
      f.args.slice(0, -2),
      f.args.map((arg) =>
        arg.startsWith("refs/heads/temp/pr-42=") ? `refs/heads/pr-43=${f.base}` : arg,
      ),
      [...f.args.slice(0, -2), "--expected-ref", `refs/heads/pr-42=${f.head}`],
      [
        ...f.args,
        "--finalized-task",
        "task",
        "--expected-head",
        f.head,
        "--worktree",
        ".worktrees/task",
      ],
      f.args.filter((_, index) => index !== 1 && index !== 2),
    ]) {
      const result = await f.run([], {}, args);
      expect(result.status, result.output).toBe(2);
      expect(f.refs()).toBe(before);
    }
  });

  it("dry-runs and atomically removes the selected refs after checkout loss, including retry", async ({
    f,
  }) => {
    const before = f.refs();
    const dry = await f.run(["--dry-run"]);
    expect(dry.status, dry.output).toBe(0);
    expect(dry.output).toContain("would remove refs/heads/pr-42");
    expect(f.refs()).toBe(before);
    const result = await f.run();
    expect(result.status, result.output).toBe(0);
    for (const ref of ["pr-42", "pr-42-prep", "temp/pr-42"]) {
      expect(result.output).toContain(`removed refs/heads/${ref}`);
      expect(f.refs()).not.toContain(`refs/heads/${ref} `);
    }
    f.preserved();
    const retry = await f.run();
    expect(retry.status, retry.output).toBe(0);
    expect(retry.output).toContain("already absent refs/heads/pr-42");
    f.preserved();
  });
});
