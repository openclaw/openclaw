import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";
import type { createBaselineFixture } from "./pr-baseline-native.test-support.js";

export const describePosix = process.platform === "win32" ? describe.skip : describe;
export const bindingRef = "refs/openclaw/pr-workflow-bindings/42";
export const lockRef = "refs/openclaw/pr-operation-locks/42";

export function advanceSuccessorMain(
  f: Pick<ReturnType<typeof createBaselineFixture>, "env" | "repo" | "root"> & { current: string },
  advanced: string,
  phase: "initial" | "tracking" | "handoff" | "qualification",
) {
  const realGit = spawnSync("sh", ["-c", "command -v git"], {
    env: f.env,
    encoding: "utf8",
  }).stdout.trim();
  const handoff = join(f.root, "handoff-reached");
  const fetched = join(f.root, "qualification-fetched");
  if (phase === "initial") {
    for (const ref of ["refs/remotes/origin/main", "refs/heads/main"]) {
      const result = spawnSync(realGit, ["-C", f.repo, "update-ref", ref, advanced, f.current], {
        env: f.env,
        encoding: "utf8",
      });
      expectExit(result, 0);
    }
  } else if (phase !== "qualification") {
    writeFileSync(
      join(f.root, "bin/node"),
      `#!/bin/sh
set -e
case " $* " in
  *' workflow-context-read '*)
    if [ ! -f '${handoff}' ]; then
      '${realGit}' -C '${f.repo}' update-ref refs/remotes/origin/main '${advanced}' '${f.current}'
      ${phase === "handoff" ? `'${realGit}' -C '${f.repo}' update-ref refs/heads/main '${advanced}' '${f.current}'` : ":"}
      printf reached > '${handoff}'
    fi ;;
esac
exec '${process.execPath}' "$@"
`,
      { mode: 0o700 },
    );
  }
  const proxy = join(f.root, "qualification-git");
  writeFileSync(
    proxy,
    `#!/usr/bin/env node
const fs = require('node:fs'), cp = require('node:child_process');
const args = process.argv.slice(2);
const target = args.find(arg => arg.includes(':refs/openclaw/pr-workflow-qualification/42/'));
if (args.includes('fetch') && target && !fs.existsSync(${JSON.stringify(fetched)})) {
  ${phase === "qualification" ? `cp.execFileSync(${JSON.stringify(realGit)}, ['-C', ${JSON.stringify(f.repo)}, 'update-ref', 'refs/heads/main', ${JSON.stringify(advanced)}, ${JSON.stringify(f.current)}]);` : ""}
}
const result = cp.spawnSync(${JSON.stringify(realGit)}, args, {stdio: 'inherit'});
if (result.error) throw result.error;
if (result.status === 0 && target) {
  fs.writeFileSync(${JSON.stringify(fetched)}, cp.execFileSync(${JSON.stringify(realGit)}, ['-C', ${JSON.stringify(f.repo)}, 'rev-parse', target.split(':')[1]]));
}
if (result.signal) process.kill(process.pid, result.signal);
else process.exit(result.status ?? 1);
`,
    { mode: 0o700 },
  );
  return { handoff, fetched, extra: { OPENCLAW_PR_GIT: proxy } };
}

export function expectExit(result: ReturnType<typeof spawnSync>, status: number) {
  expect(result.status, `${String(result.stdout)}${String(result.stderr)}`).toBe(status);
}

export function verifyPublishedMerge(
  f: ReturnType<typeof createBaselineFixture>,
  hosted: string,
  checkBucket = "pass",
) {
  const observation = {
    ...JSON.parse(f.readLocal("pr-meta.json").toString()),
    headRefOid: hosted,
    isDraft: false,
  };
  return spawnSync(
    process.platform === "darwin" ? "/bin/bash" : "bash",
    [
      "-c",
      `set -euo pipefail
script_parent_dir="$1/scripts"
for owner in worktree common gates push review prepare-core merge; do
  source "$script_parent_dir/pr-lib/$owner.sh"
done
PR_MAIN_SHA="$2"
PR_WORKFLOW_BINDING_OID=$(git rev-parse refs/openclaw/pr-workflow-bindings/42)
PR_WORKFLOW_SOURCE_REVISION=$(git show "$PR_WORKFLOW_BINDING_OID:binding.json" | jq -er .source)
check_bucket="$4"
# Reuse the already entered native checkout. Only external observations are
# fixture responses; merge's review, alias, gate and source guards stay real.
enter_worktree() { :; }
mark_pr_operation_side_effects_started() { :; }
refresh_main_snapshot() { :; }
fetch_pr_head() {
  test "$2" = "$(git -C "$FIXTURE_REPO" rev-parse topic)" || return 1
  git update-ref "$3" "$2"
  PR_HEAD_OBSERVATION="$4"
}
merge_read() {
  test "$1" = checks && test "$PREP_HEAD_SHA" = "$(git -C "$FIXTURE_REPO" rev-parse topic)" || return 1
  printf '%s\\n' "$PREP_HEAD_SHA" >.local/merge-check-target
  jq -cn --arg bucket "$check_bucket" '{transport:"graphql",payload:[{name:"openclaw/ci-gate",bucket:$bucket,state:(if $bucket == "pass" then "SUCCESS" else "FAILURE" end)}]}'
}
merge_verify 42 "$3"
`,
      "fixture-merge-admission",
      f.repo,
      f.incoming,
      JSON.stringify({
        replacementHead: "",
        autoMergeRequested: true,
        qualifiedRefusal: false,
        observation,
      }),
      checkBucket,
    ],
    { cwd: f.worktree, env: f.env, encoding: "utf8" },
  );
}

export function gitFault(
  f: Pick<ReturnType<typeof createBaselineFixture>, "env" | "repo" | "root"> & { head: string },
  phase: "before CAS" | "after CAS" | "race" | "lock race",
) {
  const realGit = spawnSync("sh", ["-c", "command -v git"], {
    env: f.env,
    encoding: "utf8",
  }).stdout.trim();
  const probe = join(f.root, "git-fault");
  writeFileSync(
    probe,
    `#!/usr/bin/env python3
import json,os,subprocess,sys,uuid
args=sys.argv[1:]
if args[-3:] == ['update-ref','--no-deref','--stdin']:
 data=sys.stdin.buffer.read()
 if ${JSON.stringify("update " + bindingRef + " ")}.encode() in data:
  if ${JSON.stringify(phase)} == 'lock race':
   git=[${JSON.stringify(realGit)},'-C',${JSON.stringify(f.repo)}]
   lock=${JSON.stringify(lockRef)}
   admitted=next(line.split()[2] for line in data.decode().splitlines() if line.startswith('verify '+lock+' '))
   assert subprocess.check_output([*git,'rev-parse',lock]).decode().strip() == admitted
   payload=subprocess.check_output([*git,'cat-file','blob',admitted]).decode()
   rows=payload.splitlines()
   assert len(rows) == 6 and rows[:2] == ['version=3','state=active']
   assert rows[-1].startswith('token=')
   rows[-1]='token='+str(uuid.uuid4())
   replacement=subprocess.check_output([*git,'hash-object','-w','--stdin'],input=('\\n'.join(rows)+'\\n').encode()).decode().strip()
   subprocess.check_call([*git,'update-ref','--no-deref',lock,replacement,admitted])
   result=subprocess.run([${JSON.stringify(realGit)},*args],input=data)
   open(${JSON.stringify(join(f.root, "fault-reached"))},'w').write(json.dumps({'admitted':admitted,'replacement':replacement,'transactionExit':result.returncode}))
   sys.exit(result.returncode)
  open(${JSON.stringify(join(f.root, "fault-reached"))},'w').write(${JSON.stringify(phase)})
  ${phase === "race" ? `subprocess.check_call([${JSON.stringify(realGit)},'-C',${JSON.stringify(f.repo)},'update-ref',${JSON.stringify(bindingRef)},${JSON.stringify(f.head)}])` : "pass"}
  ${phase === "after CAS" || phase === "race" ? `result=subprocess.run([${JSON.stringify(realGit)},*args],input=data); ${phase === "race" ? "sys.exit(result.returncode)" : "result.check_returncode()"}` : "pass"}
  sys.stderr.write('fixture ${phase} interruption\\n'); sys.exit(74)
 sys.exit(subprocess.run([${JSON.stringify(realGit)},*args],input=data).returncode)
os.execv(${JSON.stringify(realGit)},[${JSON.stringify(realGit)},*args])
`,
    { mode: 0o700 },
  );
  return { OPENCLAW_PR_GIT: probe };
}
