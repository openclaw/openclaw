import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect } from "vitest";
import { resolveNodeCompilerArgs } from "../../scripts/lib/vitest-node-args.mts";
import { copyTreeCloseOnExec } from "../helpers/close-on-exec-copy.js";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { cleanupTempDirs, useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createMergeGitFixtureFactory } from "./pr-merge-fixture-git.test-support.js";
import { createMergeGhFixturePrograms } from "./pr-merge-gh-process.test-support.js";
import {
  createPriorCiFixtureState,
  priorCiSecurityFixtureSource,
} from "./pr-merge-prior-ci.test-support.js";
import { landingSnapshotQuery } from "./pr-merge-snapshot.test-support.js";
import { validReview, writeReviewArtifacts } from "./pr-review-artifact-fixture.js";

type MergeObservation = {
  main?: string;
  pr?: Record<string, unknown>;
  advanceMain?: boolean;
  advanceMainFrom?: string;
  advanceMainAfterPolicy?: boolean;
  priorCi?: Partial<ReturnType<typeof createPriorCiFixtureState>>;
  restUnseenSuite?: string;
  advanceSeconds?: number;
};

export function createMergeOutcomeFixtureHarness() {
  const temps = useAutoCleanupTempDirTracker(afterEach);
  const templateDirs = useAutoCleanupTempDirTracker(afterAll);
  const restoredRoots = new Set<string>();
  afterEach(() => cleanupTempDirs(restoredRoots));
  let fixtureTemplate: ReturnType<typeof createFixtureTemplate> | undefined;
  const scripts = join(process.cwd(), "scripts");
  const wrapper = readFileSync(join(scripts, "pr"), "utf8");
  // Generated entrypoints need the wrapper's interpreter guard before sourcing helpers.
  const shellPreambleEnd = wrapper.indexOf("\nset -euo pipefail\n");
  if (shellPreambleEnd < 0) {
    throw new Error("PR fixture requires the wrapper's strict-mode preamble boundary");
  }
  const shellPreamble = wrapper.slice(0, shellPreambleEnd);
  const workflowGitOwner = wrapper.slice(
    wrapper.indexOf("pr_batch_wrapper_git() {"),
    wrapper.indexOf("\nEOF_WRAPPER_GIT\n}") + "\nEOF_WRAPPER_GIT\n}".length,
  );
  const workflowSelectionOwner = wrapper.slice(
    wrapper.indexOf("verify_pr_workflow_source() {"),
    wrapper.indexOf("\n# Keep dependency sourcing independent"),
  );
  const nodeExecutable = requireNodeTool("node");
  const nodeArgs = resolveNodeCompilerArgs();
  const outcomeRef = "refs/openclaw/pr-merge-outcomes/123";
  const lockRef = "refs/openclaw/pr-operation-locks/123";
  const describePosix = process.platform === "win32" ? describe.skip : describe;
  const unknownProjection = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
  const gitEnv = {
    PATH: process.env.PATH,
    // Keep native Git guard policy while isolating Git's global/system configuration.
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Merge Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Merge Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  // Git 2.45 introduced no-lazy-fetch; older Git cannot prove offline probes.
  const supportsNoLazyFetch =
    spawnSync("git", ["--no-lazy-fetch", "--version"], { env: gitEnv }).status === 0;

  function reuseCompletedSetup<
    Args extends unknown[],
    Setup extends { f: { root: string; checkpointExecutionEnvironment: () => () => void } },
  >(create: (...args: Args) => Setup): (...args: Args) => Setup {
    const completed = new Map<
      string,
      { setup: Setup; snapshot: string; restoreEnvironment: () => void }
    >();
    return (...args) => {
      const key = JSON.stringify(args);
      const cached = completed.get(key);
      if (cached) {
        // Keep absolute Git worktree links and retained evidence paths intact.
        rmSync(cached.setup.f.root, { recursive: true, force: true });
        copyTreeCloseOnExec(cached.snapshot, cached.setup.f.root);
        cached.restoreEnvironment();
        restoredRoots.add(cached.setup.f.root);
        return cached.setup;
      }
      const setup = create(...args);
      const snapshot = templateDirs.make("pr-recovery-setup-");
      // Builders settle every command and recover failed dispatch locks before returning.
      copyTreeCloseOnExec(setup.f.root, snapshot);
      completed.set(key, {
        setup,
        snapshot,
        restoreEnvironment: setup.f.checkpointExecutionEnvironment(),
      });
      return setup;
    };
  }

  function createFixtureTemplate(directory: string) {
    const root = realpathSync(directory);
    const programs = new Map<string, string>();
    const bin = join(root, "bin");
    mkdirSync(bin);
    return {
      bin,
      gitFixture: createMergeGitFixtureFactory(root, gitEnv),
      compileCache: join(root, "node-compile-cache"),
      program(name: string, contents: string, executable = false) {
        let path = programs.get(name);
        if (!path) {
          path = join(root, name);
          writeFileSync(path, contents, executable ? { mode: 0o755 } : undefined);
          programs.set(name, path);
        }
        return path;
      },
    };
  }

  function fixture(
    sourceMessage?: string,
    sourceVersions: Array<[string, string?]> = [["after\n"]],
    promisor = false,
    sourceAuthor?: { name: string; email: string },
  ) {
    const root = realpathSync(temps.make("pr-merge-outcome-"));
    const template = (fixtureTemplate ??= createFixtureTemplate(
      templateDirs.make("pr-merge-outcome-template-"),
    ));
    const { repo, remote, worktree, base, head, sourceCommits, git, tree, commit } =
      template.gitFixture(root, sourceMessage, sourceVersions, promisor, sourceAuthor);
    mkdirSync(join(worktree, ".local"));
    const prepare = (preparedHead: string, main = base, localHead = preparedHead) => {
      const review = validReview(preparedHead);
      review.pr.number = 123;
      review.recommendation = "READY FOR /prepare-pr";
      review.issueValidation.status = "valid";
      writeReviewArtifacts(worktree, review, { headSha: preparedHead, prNumber: 123 });
      writeFileSync(
        join(worktree, ".local/prep.env"),
        `PR_NUMBER=123\nPREP_HEAD_SHA=${preparedHead}\nLOCAL_PREP_HEAD_SHA=${localHead}\nPREP_MAINLINE_BASE_SHA=${main}\nPREP_REPLACED_HOSTED_ANCESTRY=false\nPREP_AUTHOR_ACCESS=external\n`,
      );
      writeFileSync(
        join(worktree, ".local/prep-context.env"),
        `PR_NUMBER=123\nPR_HEAD_SHA_BEFORE=${preparedHead}\nPREP_BRANCH=pr-123-prep\n`,
      );
      writeFileSync(
        join(worktree, ".local/gates.env"),
        `PR_NUMBER=123\nGATES_MODE=full\nLAST_VERIFIED_HEAD_SHA=${localHead}\n`,
      );
      writeFileSync(join(worktree, ".local/prep.md"), "Prepared fixture.\n");
    };
    prepare(head);
    const initial = {
      // The CLI locator can use an adapter's numeric id; REST and GraphQL expose
      // the authoritative pair independently of that projection.
      repo: {
        id: "R_kgDOQb6kRw" as string | number,
        url: "https://github.com/fixture/repo",
        nameWithOwner: "fixture/repo",
      },
      repoAuthority: {
        id: 1103012935,
        node_id: "R_kgDOQb6kRw",
        name: "repo",
        owner: { login: "fixture", type: "User" },
        full_name: "fixture/repo",
        html_url: "https://github.com/fixture/repo",
        fork: false,
        permissions: { admin: true },
        squash_merge_commit_title: "PR_TITLE",
        squash_merge_commit_message: "PR_BODY",
      } as Record<string, unknown>,
      repoAuthorityUnavailable: false,
      repoGraphql: {
        id: "R_kgDOQb6kRw",
        databaseId: 1103012935,
        url: "https://github.com/fixture/repo",
        nameWithOwner: "fixture/repo",
      },
      pr: {
        id: "fixture-pr",
        number: 123,
        url: "https://github.com/fixture/repo/pull/123",
        state: "OPEN",
        headRefOid: head,
        headRefName: "topic",
        baseRefName: "main",
        isDraft: false,
        author: { login: "fixture-contributor", __typename: "User" },
        mergeCommit: null as { oid: string } | null,
        autoMergeRequest: null as { mergeMethod: string } | null,
        isInMergeQueue: false,
        isMergeQueueEnabled: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      },
      mode: "success",
      quotaAt: "",
      quotaAfterObservations: 0,
      quotaTriggered: false,
      quotaFailuresRemaining: null as number | null,
      // Preserve GraphQL lifecycle fixtures through an explicit unsupported REST policy.
      restPolicy: "unsupported",
      restReadFailure: "",
      restDispatchChange: "",
      restMergeCommit: "",
      pooledMergeBlocked: false,
      restReadFailuresRemaining: 0,
      restReadFailureAtMainReads: [] as number[],
      restRequiredApp: 15368 as number | null,
      restContexts: ["CI"],
      restCheckApp: 15368,
      restChecks: "pass",
      restFailedContext: "",
      restDuplicate: "",
      restSuite: "pass",
      restUnseenSuite: "",
      restUnseenSuiteCount: 0,
      restBulkFault: "",
      restBulkRead: false,
      restAdvanceMain: false,
      restMainFault: "",
      restMainFaultAfterReads: 0,
      restMainReads: 0,
      tightenPolicyAfterSecurity: false,
      policyTightenedAt: -1,
      restMainAdvance: null as null | {
        boundary: "before-evidence" | "during-evidence";
        observed: boolean;
        main: string;
      },
      restObservation: null as
        | null
        | (MergeObservation & {
            gates?: string;
            restPolicy?: string;
            afterRestMainReads?: number;
            afterPolicyRead?: boolean;
            afterHistoricalRead?: boolean;
          }),
      restObservationAppliedAt: 0,
      restObservations: [] as MergeObservation[],
      restMergePayload: null as null | {
        sha: string;
        merge_method: string;
        commit_message: string;
      },
      restMergeRefusal: "",
      asyncMergeStatus: "",
      asyncMergeFault: "",
      asyncPolls: 0,
      stack: null as null | { number: number },
      graphqlMergePayloads: [] as Array<{
        pullRequestId: string;
        expectedHeadOid: string;
        mergeMethod: string;
        commitBody: string;
      }>,
      landing: "requested",
      reads: 0,
      observationReads: 0,
      graphqlMergeProjection: null as null | {
        mergeable?: string;
        mergeStateStatus?: string;
      },
      settlementSleeps: [] as number[],
      settlementCallOffsets: [] as number[],
      projectionSettlement: null as null | {
        seconds: number;
        pr: { mergeable: string; mergeStateStatus: string };
      },
      clockStep: 0,
      mainProofDelaySeconds: 0,
      mainProofDelayMain: "",
      mainProofDelayAfterObservations: 2,
      mainProofDelayedAt: null as number | null,
      observations: [] as Array<
        MergeObservation & {
          invalid?: boolean;
          unavailable?: boolean;
          advanceAfterRead?: boolean;
          reportedMain?: string;
          tamperProviderCapture?: boolean | string;
        }
      >,
      mainAdvances: [] as string[],
      calls: [] as string[][],
      nodeArgs: [] as string[],
      mutations: 0,
      providerCaptureTampered: false,
      cancellations: 0,
      cancellation: "success",
      mergeBody: null as string | null,
      previewBody: "Fixture body",
      previewHeadline: "Configured squash headline (#123)" as string | null,
      tamperMergeBody: false,
      issueCommentReads: 0,
      tamperCorrectionAtFinalReview: false,
      issueCommentsErrorAt: 0,
      comments: [] as { body: string; html_url: string }[],
      posts: 0,
      firstCommentTraceLines: null as number | null,
      invalid: false,
      unavailable: false,
      stale: false,
      drift: false,
      strictDrift: false,
      crash: "",
      comment: "success",
      admin: false,
      priorCi: createPriorCiFixtureState(sourceCommits[0]!),
      audit: false,
      auditParent: "",
      gates: "pass",
      requiredCheckName: "CI",
      refusalCapture: "error: string rewrite protection blocked unsafe input\n",
      ciExit: 0,
      duringChecks: null as null | {
        operator?: string;
        head?: string;
        preparedHead?: string;
        artifact?: string;
        bodyPath?: string;
        receiptField?: "LOCAL_PREP_HEAD_SHA" | "PREP_HEAD_SHA";
      },
      review: true,
      ready: true,
      retentionBaseRepository: null as Record<string, unknown> | null,
      retentionSourceAfterComment: null as Record<string, unknown> | null,
      retentionForkAfterComment: null as Record<string, unknown> | null,
      headRefNameAfterComment: "",
      retentionSourceRepository: null as Record<string, unknown> | null,
      retentionForkRepository: {
        id: 222,
        node_id: "R_fixtureFork",
        full_name: "fork/repo",
        name: "repo",
        owner: { login: "fork", type: "User" },
        html_url: "https://github.com/fork/repo",
        fork: true,
      } as Record<string, unknown>,
      forkMetadataAtCandidate: null as Record<string, unknown> | null,
      forkMetadataAtIntent: null as Record<string, unknown> | null,
      retentionForkPooledPermissions: { push: true, admin: true, maintain: true },
      retentionAutoDelete: false as boolean | undefined,
      retentionMetadataFault: "",
      retentionProtected: false,
      retentionBypass: false,
      retentionRuleset: false,
      retentionRulesetPolicies: [] as Array<{
        id: number;
        source: string;
        current_user_can_bypass?: string;
        pooledBypass?: string | null;
        bypass_actors: unknown;
      }>,
      retentionUnknownBypass: false,
      retentionRulesetFault: "",
      cleanup: "",
      cleanupHead: "",
      operator: "fixture-operator",
      writerLoginUnavailable: false,
    };
    const statePath = join(root, "server.json");
    const clockPath = join(root, "clock");
    writeFileSync(clockPath, "0\n");
    const save = (state: typeof initial) => {
      const temporary = `${statePath}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify(state));
      renameSync(temporary, statePath);
      if (!state.review || !state.ready) {
        const file = join(worktree, ".local/review.json");
        const review = JSON.parse(readFileSync(file, "utf8"));
        if (!state.review) {
          review.docs = "invalid";
        }
        if (!state.ready) {
          review.recommendation = "NEEDS WORK";
        }
        writeFileSync(file, JSON.stringify(review));
      }
    };
    const state = (): typeof initial => JSON.parse(readFileSync(statePath, "utf8"));
    save(initial);
    const ghPrograms = createMergeGhFixturePrograms(
      `
const file=process.env.FIXTURE_STATE;
const s=JSON.parse(fs.readFileSync(file,"utf8"));
const git=(args,input)=>execFileSync("git",["-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null",...args],{cwd:process.env.FIXTURE_REPO,env:process.env,input,encoding:"utf8"}).trim();
// A dispatch crash can interrupt the final save after its explicit checkpoint.
const save=()=>{
  const temporary=file+"."+require("node:crypto").randomUUID()+".tmp";
  fs.writeFileSync(temporary,JSON.stringify(s));
  fs.renameSync(temporary,file);
};
const out=(value)=>{
  const body=typeof value==="string"?value:JSON.stringify(value);
  const writerQuery=args.includes("--include")&&args.includes("graphql")&&args.some(arg=>/^query=\\s*query\\b/.test(arg));
  console.log(writerQuery&&typeof value!=="string"?"HTTP/2.0 200 OK\\n\\n"+body:body);
};
const fail=(text)=>{console.error(text);process.exit(1)};
if(route==="watch") {
  if(args[1]!==s.pr.headRefOid) fail("stale CI head");
  process.exit(s.ciExit);
}
// Persist buffered responses once; dispatch crashes keep their explicit checkpoint.
try {
if(route==="sleep") {
  s.settlementSleeps.push(Number(args[0]));
  s.settlementCallOffsets.push(s.calls.length);
  if(s.projectionSettlement&&s.settlementSleeps.reduce((total,seconds)=>total+seconds,0)>=s.projectionSettlement.seconds) {
    Object.assign(s.pr,s.projectionSettlement.pr);
    s.projectionSettlement=null;
  }
  process.exit(0);
}
s.nodeArgs=process.execArgv;
s.calls.push([route,...args]);
let inputPayload;
if(args[0]==="api"&&args.includes("--input")) {
  const inputPath=args[args.indexOf("--input")+1];
  if(inputPath==="-"||!require("node:path").isAbsolute(inputPath)) fail("API payload must use an absolute file, not stdin");
  if(!fs.statSync(inputPath).isFile()) fail("API payload file is unavailable");
  if(fs.readFileSync(0).length) fail("API payload leaked to child stdin");
  inputPayload=fs.readFileSync(inputPath,"utf8");
}
if(args.some(arg=>arg.includes("{owner}")||arg.includes("{repo}"))) fail("protected unresolved repository placeholder");
const main=()=>git(["--git-dir="+process.env.FIXTURE_REMOTE,"rev-parse","refs/heads/main"]);
const quota=()=>{
  s.quotaTriggered=true;
  if(args[0]==="pr") fail("GraphQL: API rate limit already exceeded for user ID 123.");
  out({data:null,errors:[{type:"RATE_LIMITED",message:"API rate limit exceeded for fixture-operator."}]});
  fail("gh: API rate limit exceeded for fixture-operator. (RATE_LIMITED)");
};
const postComment=(body)=>{
  s.posts++;
  if(s.posts===1 && process.env.GIT_TRACE2_EVENT && fs.existsSync(process.env.GIT_TRACE2_EVENT)) {
    s.firstCommentTraceLines=fs.readFileSync(process.env.GIT_TRACE2_EVENT,"utf8").split("\\n").filter(Boolean).length;
  }
  if(s.retentionSourceAfterComment) s.retentionSourceRepository=s.retentionSourceAfterComment;
  if(s.retentionForkAfterComment) s.retentionForkRepository=s.retentionForkAfterComment;
  if(s.headRefNameAfterComment) s.pr.headRefName=s.headRefNameAfterComment;
  if(s.cleanup==="absent"||s.cleanup==="advanced") {
    const remote="--git-dir="+(fs.existsSync(process.env.FIXTURE_FORK_REMOTE)?process.env.FIXTURE_FORK_REMOTE:process.env.FIXTURE_REMOTE);
    const ref="refs/heads/topic", head=s.pr.headRefOid;
    if(s.cleanup==="absent") git([remote,"update-ref","-d",ref]);
    else {
      s.cleanupHead=git([remote,"commit-tree",git([remote,"rev-parse",head+"^{tree}"]),"-p",head],"Branch advance\\n");
      git([remote,"update-ref",ref,s.cleanupHead]);
    }
  }
  const url=s.pr.url+"#issuecomment-1";
  if(s.comment!=="rejected") s.comments.push({body,html_url:url});
  if(s.comment!=="success") fail("comment response lost");
  return url;
};
if(s.restMainReads>0&&args[0]==="api"&&args.includes("repos/fixture/repo/pulls/123")&&
  (s.restReadFailuresRemaining>0||s.restReadFailureAtMainReads.includes(s.restMainReads))) {
  if(s.restReadFailuresRemaining>0) s.restReadFailuresRemaining--;
  s.restReadFailureAtMainReads=s.restReadFailureAtMainReads.filter(read=>read!==s.restMainReads);
  const primary=s.restReadFailure==="core";
  out("HTTP/2.0 403 Forbidden\\nX-RateLimit-Resource: core\\nX-RateLimit-Remaining: "+(primary?"0":"4999")+"\\n\\n"+
    JSON.stringify({message:primary?"API rate limit exceeded for fixture-operator.":s.restReadFailure==="secondary"?"You have exceeded a secondary rate limit.":"Resource not accessible by integration"}));
  fail("gh: synthetic REST read rejected (HTTP 403)");
}
const quotaRead=s.quotaAt==="checks"&&args[0]==="pr"&&args[1]==="checks"||
  s.quotaAt==="preview"&&args.some(arg=>arg.includes("viewerMergeBodyText"))||
  s.quotaAt==="observe"&&s.observationReads>=s.quotaAfterObservations&&args.includes(${JSON.stringify(landingSnapshotQuery)});
if(quotaRead&&s.quotaFailuresRemaining!==0) {
  if(s.quotaFailuresRemaining!==null) s.quotaFailuresRemaining--;
  quota();
}
const asyncMerge=args[0]==="api"&&args.includes("repos/fixture/repo/pulls/123/merge-async");
const restMerge=args[0]==="api"&&(args.includes("repos/fixture/repo/pulls/123/merge")||asyncMerge);
const deletionPolicies=[...s.retentionRulesetPolicies,...(s.retentionRuleset?[{id:42,source:"fixture/repo",pooledBypass:"never",
  current_user_can_bypass:s.retentionUnknownBypass?undefined:s.retentionBypass?"always":"never",
  bypass_actors:s.retentionBypass?[{actor_type:"RepositoryRole",actor_id:5}]:[]}]:[])];
const deletionPolicy=args[0]==="api"&&deletionPolicies.find(({id,source})=>args.includes("repos/"+source+"/rulesets/"+id));
const asyncUuid="630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
const asyncPending=()=>({status:"pending",details:{message:"Merge request is in progress.",uuid:asyncUuid,
  merge_method:"squash",merge_action:"direct_merge",expected_head_sha:s.pr.headRefOid,bypass_rules:false}});
const graphqlMerge=args[0]==="api"&&args.includes("graphql")&&args.includes("--input");
const nativeChecks=()=>[...s.priorCi.nativeChecks,...(s.priorCi.otherCheck?[{name:s.priorCi.otherCheck,kind:"check",required:true,state:"failure"}]:[])];
const restCheckRuns=()=>{
  if(["missing","status-only"].includes(s.restChecks)) return [];
  const check={id:1,head_sha:s.pr.headRefOid,name:s.restContexts[0],status:"completed",conclusion:s.gates==="pass"?"success":"failure",
    started_at:"2026-09-20T00:00:00Z",check_suite:{id:10},app:{id:s.restCheckApp,slug:s.restCheckApp===15368?"github-actions":"custom-ci"}};
  if(s.restUnseenSuite==="partial-pending") return [check,{...check,id:2,name:"detect-changes",check_suite:{id:2}}];
  if(!s.restDuplicate) {
    const checks=[...s.restContexts.filter(name=>name!==s.priorCi.missingCheck).map((name,index)=>({...check,id:index+1,name,check_suite:{id:s.priorCi.artifactBuild&&name==="openclaw/ci-gate"?30:10+index},
    ...(s.priorCi.enabled?{status:name===s.requiredCheckName&&s.gates==="pending"?"in_progress":"completed",
      conclusion:name===s.restFailedContext?"failure":name!==s.requiredCheckName?"success":s.gates==="pending"?null:s.gates==="pass"?"success":"failure"}:
      {conclusion:name===s.restFailedContext?"failure":check.conclusion})})),
      ...nativeChecks().filter(value=>value.kind==="check"&&!s.priorCi.nativeMissingResult).flatMap((value,index)=>{
        const latest={...check,app:{id:s.priorCi.nativeResultApp,slug:s.priorCi.nativeResultApp===15368?"github-actions":"custom-ci"},id:200+index,name:value.name,check_suite:{id:20+index},status:value.state==="pending"?"in_progress":"completed",conclusion:value.state==="pending"?null:value.state,started_at:"2026-09-20T00:01:00Z"};
        return value.previousFailure?[{...latest,id:300+index,check_suite:{id:25+index},conclusion:"failure",started_at:"2026-09-20T00:00:00Z"},latest]:[latest];
      })];
    return s.priorCi.currentGateChecks.length ? [
      ...checks.filter(value=>value.name!==s.requiredCheckName),
      ...s.priorCi.currentGateChecks.map(value=>({...check,id:value.id,name:value.name??s.requiredCheckName,
        status:value.status??"completed",conclusion:value.conclusion,check_suite:{id:value.suiteId},
        started_at:value.startedAt??check.started_at,
        app:{id:value.publisherId??s.restCheckApp,slug:(value.publisherId??s.restCheckApp)===15368?"github-actions":"custom-ci"}}))
    ]:checks;
  }
  return [{...check,conclusion:"failure"},{...check,id:2,check_suite:{id:20},
    started_at:s.restDuplicate==="missing-time"?null:s.restDuplicate==="same-time"?check.started_at:"2026-09-20T00:01:00Z"}];
};
const restCheckSuites=()=>{
  const suites=restCheckRuns().map(check=>{
    const running=check.status!=="completed"||s.restSuite==="rerunning"||(s.restUnseenSuite==="partial-pending"&&check.check_suite.id===2);
    return {id:check.check_suite.id,head_sha:s.pr.headRefOid,app:check.app,
      status:running?"in_progress":"completed",conclusion:running?null:check.conclusion,updated_at:"2026-09-20T00:01:00Z",latest_check_runs_count:1};
  });
  if(s.restUnseenSuite&&s.restUnseenSuite!=="partial-pending") {
    const empty=s.restUnseenSuite.startsWith("queued-empty");
    const pending=empty||["pending","other-app"].includes(s.restUnseenSuite);
    const failed=["failed","irrelevant-failure","new-gate"].includes(s.restUnseenSuite);
    for(const id of Array.from({length:s.restUnseenSuiteCount||(s.restUnseenSuite==="labeler"?2:1)},(_,index)=>30+index)) suites.push({id,head_sha:s.pr.headRefOid,
      app:{id:s.restUnseenSuite==="other-app"?999:s.restCheckApp,slug:s.restUnseenSuite==="other-app"?"another-app":s.restCheckApp===15368?"github-actions":"custom-ci"},
      status:empty?"queued":pending?"in_progress":"completed",conclusion:pending?null:failed?"failure":"skipped",
      updated_at:s.restUnseenSuite==="missing-version"?undefined:"2026-09-20T00:01:00Z",
      latest_check_runs_count:s.restUnseenSuite==="missing-count"?undefined:empty?0:["failed","hidden-skipped","new-gate"].includes(s.restUnseenSuite)?1:3});
  }
  return suites;
};
const suiteChecks=(suite)=>{
  const id=suite.id;
  const names=s.restUnseenSuite.startsWith("queued-empty")?[]:s.restUnseenSuite==="new-gate"?[s.requiredCheckName]:["failed","hidden-skipped"].includes(s.restUnseenSuite)?["CI"]:["label","label-issues","backfill-pr-labels"];
  return names.map((name,index)=>({id:id*100+index,head_sha:s.pr.headRefOid,name,app:suite.app,check_suite:{id},
    status:"completed",conclusion:suite.conclusion,started_at:s.restUnseenSuite==="new-gate"?"2026-09-20T00:01:00Z":"2026-09-20T00:00:00Z"}));
};
const currentSuite=(suite)=>suite.id<30?suite:s.restUnseenSuite==="changed-suite"?{...suite,updated_at:"2026-09-20T00:02:00Z"}:
  ["changed-count","queued-empty-drift"].includes(s.restUnseenSuite)?{...suite,latest_check_runs_count:4}:suite;
const paginated=(values,key,total=values.length,size=100)=>Array.from({length:Math.max(1,Math.ceil(values.length/size))},(_,index)=>({total_count:total,[key]:values.slice(index*size,index*size+size)}));
const advanceClock=(seconds)=>{
  const clock=process.env.FIXTURE_CLOCK;
  fs.writeFileSync(clock,String(Number(fs.readFileSync(clock,"utf8"))+seconds)+"\\n");
};
const advanceMain=(parent=main())=>{
  const previous=main();
  const next=git(["--git-dir="+process.env.FIXTURE_REMOTE,"commit-tree",git(["--git-dir="+process.env.FIXTURE_REMOTE,"rev-parse",parent+"^{tree}"]),"-p",parent],"Remote advance "+(s.mainAdvances.length+1)+"\\n");
  git(["--git-dir="+process.env.FIXTURE_REMOTE,"update-ref","refs/heads/main",next,previous]);
  s.mainAdvances.push(next);
};
const applyRestObservation=(next=s.restObservation)=>{
  const deferred=next.advanceMainAfterPolicy?{advanceMain:true,advanceMainFrom:next.advanceMainFrom,afterPolicyRead:true}:null;
  if(next.main) git(["push","-q","--force","origin",next.main+":refs/heads/main"]);
  if(next.pr) Object.assign(s.pr,next.pr);
  if(next.advanceMain) advanceMain(next.advanceMainFrom);
  if(next.gates) s.gates=next.gates;
  if(next.restPolicy) s.restPolicy=next.restPolicy;
  if(next.priorCi) Object.assign(s.priorCi,next.priorCi);
  if(next.restUnseenSuite) s.restUnseenSuite=next.restUnseenSuite;
  if(next.advanceSeconds) advanceClock(next.advanceSeconds);
  s.restObservationAppliedAt=s.restMainReads;s.restObservation=deferred;
};
${priorCiSecurityFixtureSource}
if(securityResponse()) {
  if(s.tightenPolicyAfterSecurity&&s.restMainReads>0&&args.includes("repos/fixture/repo/actions/runs/901")) {
    s.priorCi.reviewCount=2;
    s.policyTightenedAt=s.calls.length-1;
    s.tightenPolicyAfterSecurity=false;
  }
}
else if(args[0]==="browse") out(s.repo.url);
else if(args[0]==="repo") out(args.includes("--jq")?s.repo.nameWithOwner:s.repo);
else if(args[0]==="api"&&args.includes("rate_limit")) out({resources:{graphql:{remaining:0,limit:5000,reset:1900000000},core:{remaining:4999,limit:5000,reset:1900000000}}});
else if(args[0]==="api"&&args.includes("repos/fork/repo")) {
  const writer=route==="direct"&&args.includes("--include");
  const meta=writer?s.retentionForkRepository:{...s.retentionForkRepository,permissions:s.retentionForkPooledPermissions};
  out(args.includes("--include")?"HTTP/2.0 200 OK\\n\\n"+JSON.stringify(meta):meta);
}
else if(args[0]==="api"&&args.includes("repos/fixture/repo")) {
  if(!args.includes("Cache-Control: max-age=0")) fail("missing live repository header");
  if(!args.includes("--hostname")) fail("missing repository hostname");
  if(s.repoAuthorityUnavailable) fail("repository metadata unavailable");
  if(s.restDispatchChange&&s.restDispatchChange!=="projection") {
    const retained=spawnSync("git",["show","refs/openclaw/pr-merge-outcomes/123:outcome.json"],{cwd:process.env.FIXTURE_REPO,env:process.env,encoding:"utf8"});
    if(retained.status===0) {
      const intent=JSON.parse(retained.stdout);
      if(intent.phase==="intent"&&intent.accepted===false) {
        if(s.restDispatchChange==="identity") s.pr.headRefOid=git(["rev-parse",s.pr.headRefOid+"^"]);
        if(s.restDispatchChange==="policy") s.restContexts=["Reconfigured CI"];
        s.restDispatchChange="";
      }
    }
  }
  const metadata={...s.repoAuthority,delete_branch_on_merge:s.retentionAutoDelete};
  if(s.retentionMetadataFault==="missing") delete metadata.delete_branch_on_merge;
  if(s.retentionMetadataFault==="null") metadata.delete_branch_on_merge=null;
  if(s.retentionMetadataFault==="string") metadata.delete_branch_on_merge="true";
  if(s.retentionMetadataFault==="identity") metadata.id=222;
  const status=s.retentionMetadataFault==="http"?"503 Service Unavailable":"200 OK";
  out(args.includes("--include")?"HTTP/2.0 "+status+"\\n\\n"+JSON.stringify(metadata):s.repoAuthority);
}
else if(args[0]==="api"&&args.includes("repos/fixture/repo/rulesets/41")) {
  if(!args.includes("--include")||!args.includes("Cache-Control: max-age=0")) fail("ruleset authority must use the live writer");
  s.priorCi.rulesetReads++;
  out("HTTP/2.0 200 OK\\n\\n"+JSON.stringify({id:41,source:"fixture/repo",source_type:"Repository",target:"branch",enforcement:"active",
    current_user_can_bypass:s.priorCi.revokeRulesetAfterRead&&s.priorCi.rulesetReads>s.priorCi.revokeRulesetAfterReads?"never":s.priorCi.rulesetBypass,
    rules:[{type:"required_status_checks",parameters:{required_status_checks:[{context:"openclaw/ci-gate",integration_id:s.restRequiredApp}]}}]}));
}
else if(args[0]==="api"&&args.some(arg=>arg.startsWith("orgs/fixture/memberships/"))) {
  s.priorCi.membershipReads++;
  if(s.priorCi.revokeMembershipAfterReads&&s.priorCi.membershipReads>s.priorCi.revokeMembershipAfterReads) {
    out('HTTP/2.0 404 Not Found\\n\\n{"message":"Not Found"}');fail("gh: Not Found (HTTP 404)");
  }
  out("HTTP/2.0 200 OK\\n\\n"+JSON.stringify({state:"active",role:s.priorCi.membership,user:{login:s.operator}}));
}
else if(args[0]==="api"&&args.some(arg=>arg.startsWith("repos/fixture/repo/actions/runs/502"))) {
  const fault=s.priorCi.artifactFault;
  const run={id:502,workflow_id:52,run_attempt:fault==="primary attempt"?3:2,check_suite_id:30,head_sha:fault==="primary head"?s.base:s.pr.headRefOid,
    repository:{full_name:s.repo.nameWithOwner},path:".github/workflows/ci.yml",event:"pull_request",head_branch:s.pr.headRefName,
    head_repository:s.priorCi.sourceRepository,status:"completed",conclusion:fault==="primary failed"?"failure":"success",
    pull_requests:[{number:fault==="primary PR"?124:123,head:{sha:s.pr.headRefOid},base:{repo:{id:s.repoAuthority.id}}}]};
  const jobs=["openclaw/ci-gate","security-fast"].map((name,index)=>({id:701+index,name,run_id:502,head_sha:s.pr.headRefOid,
    status:"completed",conclusion:fault==="primary security"&&index===1?"failure":"success",
    check_run_url:"https://api.github.com/repos/fixture/repo/check-runs/1"}));
  out(args.some(arg=>arg.includes("/jobs?"))?[{total_count:jobs.length,jobs}]:run);
}
else if(args[0]==="api"&&args.some(arg=>arg.startsWith("repos/fixture/repo/actions/runs/501"))) {
  const jobs=s.priorCi.jobs??[{name:"openclaw/ci-gate",status:"completed",conclusion:"success",head_sha:s.priorCi.runHead,run_id:501}];
  const jobsEndpoint=args.find(arg=>arg.includes("/jobs?"));
  if(jobsEndpoint) {
    const size=Number(new URL("https://api.github.com/"+jobsEndpoint).searchParams.get("per_page")??30);
    if(jobs.length>20&&size>20) fail("gh: Bad Gateway (HTTP 502)");
    const pages=paginated(jobs,"jobs",jobs.length,size);
    if(s.priorCi.jobPageFault==="truncated") pages.pop();
    if(s.priorCi.jobPageFault==="duplicate") pages.at(-1).jobs[0]=pages[0].jobs[0];
    if(s.priorCi.jobPageFault==="inconsistent-total") pages.at(-1).total_count++;
    out(args.includes("--paginate")&&args.includes("--slurp")?pages:pages[0]);
  }
  else out({id:501,workflow_id:51,created_at:"2026-09-20T00:00:00Z",run_attempt:args.includes("repos/fixture/repo/actions/runs/501")?s.priorCi.latestAttempt:2,check_suite_id:10,head_sha:s.priorCi.runHead,repository:{full_name:s.repo.nameWithOwner},path:s.priorCi.workflowPath,event:s.priorCi.event,head_branch:s.priorCi.branch,head_repository:s.priorCi.runRepository??s.priorCi.sourceRepository,status:"completed",conclusion:s.priorCi.runConclusion,pull_requests:s.priorCi.event==="pull_request"&&!s.priorCi.omitPullRequests?[{number:123,head:{sha:s.pr.headRefOid},base:{repo:{id:s.repoAuthority.id}}}]:[]});
  if(s.restObservation?.afterHistoricalRead&&s.restMainReads>0) applyRestObservation();
}
else if(args[0]==="api"&&args.some(arg=>arg.startsWith("repos/fixture/repo/check-runs/601"))) {
  if(!args.includes("Cache-Control: max-age=0")) fail("missing live deadline header");
  const annotations=args.some(arg=>arg.includes("/annotations?"));
  out(annotations?[s.priorCi.deadline.annotations]:s.priorCi.deadline.check);
}
else if(args.includes("graphql")&&args.some(arg=>arg.includes("reviewThreads("))) {
  const start=Number(args.find(arg=>arg.startsWith("cursor="))?.slice(7)??0);
  const artifactCheck=(id,name,conclusion)=>({__typename:"CheckRun",databaseId:id,name,status:"COMPLETED",conclusion,
    isRequired:s.priorCi.artifactFault==="required",checkSuite:{databaseId:s.priorCi.artifactFault==="suite"?11:10,
      app:{databaseId:15368},workflowRun:{databaseId:501,event:"pull_request",runAttempt:2,createdAt:"2026-09-20T00:00:00Z",workflow:{databaseId:51}}}});
  const artifactNodes=s.priorCi.artifactBuild?[artifactCheck(601,"build-artifacts","FAILURE"),artifactCheck(602,"admission","SKIPPED")]:[];
  if(s.priorCi.artifactFault==="new run") artifactNodes.push({...artifactCheck(603,"admission","SKIPPED"),
    checkSuite:{databaseId:12,app:{databaseId:15368},workflowRun:{databaseId:503,event:"pull_request",runAttempt:1,createdAt:"2026-09-20T00:01:00Z",workflow:{databaseId:51}}}});
  if(s.priorCi.artifactBuild) artifactNodes.push(...["admission","build-artifacts"].map((name,index)=>({...artifactCheck(590+index,name,"SKIPPED"),
    checkSuite:{databaseId:9,app:{databaseId:15368},workflowRun:{databaseId:500,event:"pull_request",runAttempt:1,createdAt:"2026-09-19T00:00:00Z",workflow:{databaseId:51}}}})));
  const nodes=[...artifactNodes,...Array.from({length:s.priorCi.nativeOptionalCount},(_,index)=>({__typename:"CheckRun",name:"optional-"+index,isRequired:false})),
    ...nativeChecks().flatMap(check=>{
      const node=check.kind==="status"?{__typename:"StatusContext",context:check.name,state:check.state.toUpperCase(),isRequired:check.required}:
        {__typename:"CheckRun",name:check.name,status:"COMPLETED",conclusion:check.state.toUpperCase(),isRequired:check.required,checkSuite:{app:{databaseId:s.restCheckApp}}};
      return check.previousFailure?[node,node]:[node];
    })];
  const page=nodes.slice(start,start+100);
  const fault=s.priorCi.nativePageFault;
  out({data:{repository:{pullRequest:{headRefOid:start&&fault==="head"?"f".repeat(40):s.pr.headRefOid,reviewDecision:s.priorCi.reviewDecision,reviewThreads:{nodes:[{isResolved:s.priorCi.resolved}],pageInfo:{hasNextPage:false}},
    commits:{nodes:[{commit:{oid:start&&fault==="commit"?"f".repeat(40):s.pr.headRefOid,statusCheckRollup:{contexts:{nodes:page,totalCount:nodes.length+(start&&fault==="total"?1:0),pageInfo:{hasNextPage:start+100<nodes.length,endCursor:fault==="cursor"?"0":String(start+100)}}}}}]}}}}});
  if(s.priorCi.mutateEvidence) fs.appendFileSync(s.priorCi.evidencePath," ");
}
else if(args[0]==="api"&&args.includes("user")) {
  if(route==="direct"&&JSON.stringify(args)===JSON.stringify(["api","--hostname","github.com","user","--include"])) {
    if(s.writerLoginUnavailable) {
      out('HTTP/2.0 403 Forbidden\\n\\n{"message":"Resource not accessible by integration"}');
      fail("gh: Resource not accessible by integration (HTTP 403)");
    }
    out("HTTP/2.0 200 OK\\n\\n"+JSON.stringify({login:s.operator}));
  } else out("relay-reader");
}
else if(args[0]==="api"&&args.includes("repos/fixture/repo/pulls/123")) {
  if(s.repoAuthorityUnavailable) fail("repository metadata unavailable");
  // Projection hints cannot trigger a fault scheduled inside a complete REST observation.
  if(s.restMainReads>0&&s.restObservation&&!s.restObservation.afterPolicyRead&&!s.restObservation.afterHistoricalRead&&s.restObservation.afterRestMainReads===undefined&&
    (s.quotaTriggered||(s.graphqlMergeProjection&&s.observationReads>0))) {
    applyRestObservation();
  }
  const pendingDispatchProjection=s.restDispatchChange==="projection"&&process.env.OCTOPOOL_DIAGNOSTICS==="1";
  const record={node_id:s.pr.id,number:s.pr.number,html_url:s.pr.url,title:"Fixture repair",body:s.previewBody,
    state:s.pr.state==="OPEN"?"open":"closed",merged:s.pr.state==="MERGED",merged_at:s.pr.state==="MERGED"?"2026-09-20T00:00:00Z":null,
    merge_commit_sha:s.pr.mergeCommit?.oid??null,draft:s.pr.isDraft,stack:s.stack,
    auto_merge:s.pr.autoMergeRequest?{merge_method:s.pr.autoMergeRequest.mergeMethod.toLowerCase()}:null,
    head:{sha:s.pr.headRefOid,ref:s.pr.headRefName,repo:s.retentionSourceRepository??(s.priorCi.enabled?{...s.repoAuthority,...s.priorCi.sourceRepository}:s.repoAuthority)},base:{ref:s.pr.baseRefName,sha:main(),repo:s.retentionBaseRepository??s.repoAuthority},
    user:{id:1001,login:s.pr.author.login,type:s.pr.author.__typename},created_at:"2026-09-20T00:00:00Z",changed_files:securityFiles().length,
    mergeable:pendingDispatchProjection?null:s.pr.mergeable==="UNKNOWN"?null:s.pr.mergeable==="MERGEABLE",
    mergeable_state:pendingDispatchProjection?"unknown":s.pooledMergeBlocked&&!args.includes("--include")?"blocked":s.pr.mergeStateStatus.toLowerCase()};
  if(s.restMergeCommit==="missing") delete record.merge_commit_sha;
  else if(s.restMergeCommit) record.merge_commit_sha=({null:null,empty:"",malformed:"not-a-commit"})[s.restMergeCommit];
  out(args.includes("--include")?"HTTP/2.0 200 OK\\n\\n"+JSON.stringify(record):record);
}
else if(args[0]==="api"&&args.includes("repos/fixture/repo/git/ref/heads/main")) {
  if(s.restMainReads%2===0&&s.restObservations.length) applyRestObservation(s.restObservations.shift());
  if(s.restObservation?.main&&!s.restObservation.afterPolicyRead&&s.restMainReads===0&&s.observationReads>0) applyRestObservation();
  s.restMainReads++;
  if(s.restMainAdvance&&s.pr.state==="OPEN") {
    const retained=spawnSync("git",["show","refs/openclaw/pr-merge-outcomes/123:outcome.json"],{cwd:process.env.FIXTURE_REPO,env:process.env,encoding:"utf8"});
    if(retained.status===0) {
      const intent=JSON.parse(retained.stdout);
      if(intent.phase==="intent"&&intent.accepted===false) {
        if(s.restMainAdvance.boundary==="before-evidence"||s.restMainAdvance.observed) {
          git(["push","-q","origin",s.restMainAdvance.main+":refs/heads/main"]);
          s.restMainAdvance=null;
        } else s.restMainAdvance.observed=true;
      }
    }
  }
  const reference={ref:"refs/heads/main",object:{type:"commit",sha:main()}};
  if(s.restMainReads>s.restMainFaultAfterReads) {
    if(s.restMainFault==="wrong-ref") reference.ref="refs/tags/main";
    if(s.restMainFault==="wrong-type") reference.object.type="tag";
    if(s.restMainFault==="missing-object") delete reference.object;
    if(s.restMainFault==="invalid-sha") reference.object.sha="not-a-commit";
    if(s.restMainFault==="unavailable-sha-once") {reference.object.sha="f".repeat(40);s.restMainFault="";}
  }
  out(reference);
  if(s.restObservation?.afterRestMainReads===s.restMainReads) applyRestObservation();
  if(s.pr.state==="MERGED"&&s.restAdvanceMain) {s.restAdvanceMain=false;advanceMain();}
}
else if(args[0]==="api"&&args.some(arg=>["repos/fixture/repo/branches/topic","repos/fork/repo/branches/topic"].includes(arg))) {
  const remote=args.includes("repos/fork/repo/branches/topic")?process.env.FIXTURE_FORK_REMOTE:process.env.FIXTURE_REMOTE;
  out({name:"topic",commit:{sha:git(["--git-dir="+remote,"rev-parse","topic"])},protected:s.retentionProtected});
}
else if(args[0]==="api"&&args.some(arg=>["repos/fixture/repo/rules/branches/topic?per_page=100","repos/fork/repo/rules/branches/topic?per_page=100"].includes(arg))) {
  if(!args.includes("--paginate")||!args.includes("--slurp")||args.includes("--include")) fail("expected paginated effective rules");
  out([deletionPolicies.map(({id,source})=>({type:"deletion",ruleset_source_type:"Repository",ruleset_source:source,ruleset_id:id}))]);
}
else if(deletionPolicy) {
  const {pooledBypass,...policy}=deletionPolicy;
  const writer=route==="direct"&&args.includes("--include");
  if(!writer&&pooledBypass!==undefined) {
    policy.current_user_can_bypass=pooledBypass??undefined;
    policy.bypass_actors=[];
  }
  if(writer&&s.retentionRulesetFault==="foreign") policy.source="another/repo";
  const details={...policy,source_type:"Repository",target:"branch",enforcement:"active",rules:[{type:"deletion"}]};
  const status=writer&&s.retentionRulesetFault==="http"?"503 Service Unavailable":"200 OK";
  out(args.includes("--include")?"HTTP/2.0 "+status+"\\n\\n"+JSON.stringify(details):details);
}
else if(args[0]==="api"&&args.some(arg=>["repos/fixture/repo/branches/topic/protection","repos/fork/repo/branches/topic/protection"].includes(arg))) {
  out({allow_deletions:{enabled:false},enforce_admins:{enabled:!s.retentionBypass}});
}
else if(args[0]==="api"&&args.includes("repos/fixture/repo/branches/main/protection")) {
  if(s.restPolicy==="classic") out('HTTP/2.0 200 OK\\n\\n{}');
  else if(s.restPolicy==="not-found") {out('HTTP/2.0 404 Not Found\\n\\n{"message":"Not Found"}');fail("gh: Not Found (HTTP 404)");}
  else {out('HTTP/2.0 404 Not Found\\n\\n{"message":"Branch not protected"}');fail("gh: Branch not protected (HTTP 404)");}
}
else if(args[0]==="api"&&args.some(arg=>arg.startsWith("repos/fixture/repo/rules/branches/main?"))) {
  out(s.restPolicy==="missing"?[null]:[[
    {type:"required_status_checks",...(s.priorCi.rulesetBypass?{ruleset_id:41,ruleset_source:"fixture/repo",ruleset_source_type:"Repository"}:{}),parameters:{required_status_checks:s.restContexts.filter(context=>!s.priorCi.rulesetBypass||context==="openclaw/ci-gate").map(context=>({context,integration_id:s.restRequiredApp}))}},
    ...(s.priorCi.rulesetBypass?[{type:"required_status_checks",parameters:{required_status_checks:s.restContexts.filter(context=>context!=="openclaw/ci-gate").map(context=>({context,integration_id:s.restRequiredApp}))}}]:[]),
    ...(s.priorCi.enabled?[{type:"pull_request",parameters:{required_approving_review_count:s.priorCi.reviewCount,require_code_owner_review:s.priorCi.requireCodeOwners,require_last_push_approval:s.priorCi.requireLastPush,required_review_thread_resolution:s.priorCi.requireThreads}}]:[]),
    ...(s.restPolicy==="queue"?[{type:"merge_queue"}]:s.restPolicy==="unsupported"?[{type:"workflows"}]:[])
  ]]);
  if(s.restObservation?.afterPolicyRead&&s.restMainReads>0) applyRestObservation();
}
else if(args[0]==="api"&&args.some(arg=>arg.startsWith("repos/fixture/repo/check-suites/"))) {
  const endpoint=args.find(arg=>arg.startsWith("repos/fixture/repo/check-suites/"));
  const id=Number(endpoint.split("/")[4]);
  const suite=restCheckSuites().find(suite=>suite.id===id);
  if(!suite) fail("unknown check suite");
  if(endpoint.includes("/check-runs?")) {
    const checks=suiteChecks(suite);
    out(paginated(checks,"check_runs",checks.length+(s.restUnseenSuite==="incomplete-suite"?1:0)));
  } else out(currentSuite(suite));
}
else if(args[0]==="api"&&args.some(arg=>arg.includes("/check-runs?"))) {
  const endpoint=args.find(arg=>arg.includes("/check-runs?"));
  const context=new URL(endpoint,"https://github.com").searchParams.get("check_name");
  let checks=restCheckRuns().filter(check=>context===null||check.name===context);
  if(context===null) {
    checks.push(...restCheckSuites().filter(suite=>suite.id>=30).flatMap(suiteChecks));
    s.restBulkRead=true;
    if(s.restBulkFault==="duplicate") checks.push(checks.at(-1));
    if(s.restBulkFault==="head") checks.at(-1).head_sha="f".repeat(40);
    if(s.restBulkFault==="app") checks.at(-1).app={id:999};
    if(s.restBulkFault==="suite") checks.at(-1).check_suite={id:9999};
  }
  const pages=paginated(checks,"check_runs",checks.length+(context===null&&s.restUnseenSuite==="incomplete-suite"?1:0));
  if(context===null&&s.restBulkFault==="partial") pages.pop();
  if(context===null&&s.restBulkFault==="changed-total") pages.at(-1).total_count++;
  out(pages);
}
else if(args[0]==="api"&&args.some(arg=>arg.includes("/status?"))) {
  const statuses=["bound-status","status-only","wrong-app-status","failed-status"].includes(s.restChecks)?[{id:2,context:"CI",state:s.restChecks==="failed-status"?"failure":"success"}]:[];
  out([{total_count:statuses.length,sha:s.pr.headRefOid,state:s.restChecks==="inconsistent-status"?"failure":statuses[0]?.state??"pending",statuses}]);
}
else if(args[0]==="api"&&args.some(arg=>arg.includes("/check-suites?"))) {
  let suites=restCheckSuites();
  if(s.restBulkRead) {
    suites=suites.map(currentSuite);
    if(s.restBulkFault==="removed-suite") suites.pop();
    if(s.restBulkFault==="duplicate-suite") suites[suites.length-1]=suites[0];
    s.restBulkRead=false;
  }
  out(args.includes("--slurp")?paginated(suites,"check_suites"):{total_count:suites.length,check_suites:suites});
}
else if(args[0]==="api"&&args.some(arg=>arg.startsWith("repos/fixture/repo/actions/runs?"))) {
  const checks=restCheckRuns();
  if(s.restUnseenSuite==="new-gate") checks.push(...restCheckSuites().filter(suite=>suite.id>=30).flatMap(suiteChecks));
  const runs=checks.map((check,index)=>({id:100+index,head_sha:s.pr.headRefOid,check_suite_id:check.check_suite.id,
    workflow_id:index===1&&s.restDuplicate==="other-workflow"?43:42,event:s.priorCi.currentGateChecks.find(value=>value.id===check.id)?.event??(s.restChecks==="manual-only"||(index===0&&s.restDuplicate==="manual-event")?"workflow_dispatch":index===1&&s.restDuplicate==="other-event"?"push":"pull_request")}));
  if(s.restDuplicate==="missing-mapping") runs.pop();
  if(s.restDuplicate==="ambiguous-mapping") runs.push({...runs[1],id:103,workflow_id:44});
  out([{total_count:runs.length,workflow_runs:runs}]);
}
else if(args[0]==="pr"&&args[1]==="checks") {
  if(s.duringChecks?.bodyPath) fs.writeFileSync(s.duringChecks.bodyPath,"Changed later");
  if(s.duringChecks?.operator) s.operator=s.duringChecks.operator;
  if(s.duringChecks?.head) s.pr.headRefOid=s.duringChecks.head;
  if(s.duringChecks?.preparedHead) git(["update-ref","refs/heads/pr-123-prep",s.duringChecks.preparedHead]);
  if(s.duringChecks?.artifact) {
    const path=process.env.FIXTURE_REPO+"/.worktrees/pr-123/.local/"+s.duringChecks.artifact;
    fs.appendFileSync(path,"\\n# changed during checks\\n");
  }
  if(s.duringChecks?.receiptField) { const receipt=process.env.FIXTURE_REPO+"/.worktrees/pr-123/.local/prep.env"; fs.writeFileSync(receipt,fs.readFileSync(receipt,"utf8").replace(new RegExp("^"+s.duringChecks.receiptField+"=.*$","m"),s.duringChecks.receiptField+"="+main())); }
  out([{name:s.requiredCheckName,bucket:s.gates,state:s.gates==="pass"?"SUCCESS":s.gates==="pending"?"PENDING":"FAILURE"},...(s.priorCi.otherCheck?[{name:s.priorCi.otherCheck,bucket:"fail",state:"FAILURE"}]:[])]);}
else if(args[0]==="pr"&&args[1]==="view") {
  const fields=args[args.indexOf("--json")+1].split(",");
  if(fields.includes("headRefName")&&!fields.includes("headRefOid")) fail("missing live cleanup metadata");
  const pr={...s.pr,changedFiles:0,files:[],baseRefOid:main(),baseRepository:s.repoGraphql,
    headRepository:{id:s.repoGraphql.id,name:"repo",nameWithOwner:"fixture/repo",url:s.repo.url},headRepositoryOwner:{login:"fixture"}};
  if(s.retentionSourceRepository) {
    const head=s.retentionSourceRepository;
    pr.headRepository={id:head.node_id,name:head.name,nameWithOwner:head.full_name,url:head.html_url};
    pr.headRepositoryOwner=head.owner;
  }
  if(route==="path"&&s.stale) {pr.state="OPEN";pr.mergeCommit=null;}
  if(args.includes("--jq")) {const q=args[args.indexOf("--jq")+1];out(q===".state"?pr.state:q===".mergeCommit.oid"?pr.mergeCommit?.oid??"null":pr.url);}
  else out(pr);
} else if(args[0]==="api"&&args.includes("repos/fixture/repo/pulls/123/merge-async/"+asyncUuid)) {
  const record=JSON.parse(git(["show","refs/openclaw/pr-merge-outcomes/123:outcome.json"]));
  if(record.asyncMerge?.uuid!==asyncUuid||!record.accepted) fail("UUID not retained before polling");
  if(!args.includes("Cache-Control: max-age=0")) fail("cached async result");
  s.asyncPolls++;
  if(s.asyncMergeStatus==="expired") {out('HTTP/2.0 404 Not Found\\n\\n{"message":"Not Found"}');fail("gh: Not Found (HTTP 404)");}
  const result=s.asyncMergeStatus==="pending"?asyncPending():{status:s.asyncMergeStatus,
    details:{message:"Fixture async result",...(s.asyncMergeStatus==="merged"?{sha:s.pr.mergeCommit?.oid}: {})}};
  if(s.asyncMergeFault==="head") result.details.expected_head_sha="f".repeat(40);
  if(s.asyncMergeFault==="sha") result.details.sha="f".repeat(40);
  out("HTTP/2.0 200 OK\\n\\n"+JSON.stringify(result));
} else if((args[0]==="pr"&&args[1]==="merge")||restMerge||graphqlMerge) {
  if(s.mode==="octopool-refusal") {
    if(process.env.OCTOPOOL_DIAGNOSTICS!=="1"||!args.includes("--subject")) fail("missing protected merge publication inputs");
    process.stderr.write(s.refusalCapture);process.exit(1);
  }
  s.mutations++;
  if(s.quotaAt==="mutation") {s.quotaAt="observe";quota();}
  if(restMerge) {
    if(!args.includes("PUT")) fail("invalid REST merge request");
    s.restMergePayload=JSON.parse(inputPayload);
    if(s.restMergePayload.sha!==s.pr.headRefOid||s.restMergePayload.merge_method!=="squash") fail("unpinned REST merge request");
    s.mergeBody=s.restMergePayload.commit_message;
    if(s.restMergeRefusal) {process.stdout.write(s.restMergeRefusal);process.exit(1);}
    if(asyncMerge) {
      if(s.restMergePayload.merge_action!=="direct_merge"||s.restMergePayload.bypass_rules!==false) fail("invalid async merge options");
      if(s.asyncMergeStatus) {
        const result=asyncPending();
        if(s.asyncMergeFault==="uuid") delete result.details.uuid;
        out("HTTP/2.0 "+(s.asyncMergeFault==="conflict"?"409 Conflict":"202 Accepted")+"\\n\\n"+JSON.stringify(result));
        if(s.asyncMergeFault==="conflict") fail("gh: Conflict (HTTP 409)");
        process.exit(0);
      }
    }
  }
  if(graphqlMerge) {
    const payload=JSON.parse(inputPayload);
    if(payload.query!=="mutation PullRequestMerge($input:MergePullRequestInput!){mergePullRequest(input:$input){clientMutationId}}") fail("invalid direct merge mutation");
    const input=payload.variables.input;
    if(JSON.stringify(Object.keys(input).sort())!==JSON.stringify(["commitBody","expectedHeadOid","mergeMethod","pullRequestId"])||
      input.pullRequestId!==s.pr.id||input.expectedHeadOid!==s.pr.headRefOid||input.mergeMethod!=="SQUASH"||typeof input.commitBody!=="string") fail("invalid pinned direct squash request");
    if(s.pr.isMergeQueueEnabled||s.pr.isInMergeQueue||s.pr.autoMergeRequest||s.admin) fail("special route reached direct merge");
    s.graphqlMergePayloads.push(input);
    s.mergeBody=input.commitBody;
  }
  if(args.includes("--body-file")) s.mergeBody=fs.readFileSync(args[args.indexOf("--body-file")+1],"utf8");
  if(args.includes("--disable-auto")) fail("unexpected cancellation");
  if(s.mode==="pending"||s.mode==="pending-error") {
    s.pr.autoMergeRequest={mergeMethod:"SQUASH"};s.pr.isInMergeQueue=s.pr.isMergeQueueEnabled;
    if(s.mode==="pending-error") fail("502 after enablement");
  } else {
    if(s.mode!=="unapplied") {
      let parent=main();
      if(s.mode==="advance-at-dispatch") {
        const sibling=git(["hash-object","-w","--stdin"],"advanced\\n");
        const owner=git(["rev-parse",parent+":owner.txt"]);
        const nextTree=git(["mktree"],"100644 blob "+owner+"\\towner.txt\\n100644 blob "+sibling+"\\tsibling.txt\\n");
        parent=git(["commit-tree",nextTree,"-p",parent],"Unrelated advance\\n");
      }
      let landed;
      if(args.includes("--rebase")||s.landing==="rebase") {
        const rebaseDir=process.env.FIXTURE_REPO+"/server-rebase";
        const sourceBase=git(["merge-base",parent,s.pr.headRefOid]);
        git(["worktree","add","-q","--detach",rebaseDir,s.pr.headRefOid]);
        git(["-C",rebaseDir,"rebase","--onto",parent,sourceBase]);
        landed=git(["-C",rebaseDir,"rev-parse","HEAD"]);
        git(["worktree","remove",rebaseDir]);
      } else {
        const tree=git(["merge-tree","--write-tree",parent,s.pr.headRefOid]);
        const parents=args.includes("--merge")?["-p",parent,"-p",s.pr.headRefOid]:["-p",parent];
        landed=git(["commit-tree",tree,...parents],"Landed\\n");
      }
      if(s.landing==="mismatch") landed=git(["commit-tree",git(["rev-parse",parent+"^{tree}"]),"-p",parent,...(args.includes("--merge")?["-p",s.pr.headRefOid]:[])],"Mismatched receipt\\n");
      git(["push","-q","origin",landed+":refs/heads/main"]);
      s.landed=landed;
      if(s.mode!=="applied-open"||s.mutations>1) {s.pr.state="MERGED";s.pr.mergeCommit={oid:landed};}
    }
    if(s.crash==="dispatch") {save();process.kill(Number(process.env.FIXTURE_LEADER),"SIGKILL");process.exit(1);}
    if(s.mutations===1&&["applied-open","applied-merged","unapplied"].includes(s.mode)) fail("non-200 OK status code: 502 Bad Gateway");
  }
  if(asyncMerge) out("HTTP/2.0 200 OK\\n\\n"+JSON.stringify({status:"merged",details:{message:"Pull request is already merged.",sha:s.pr.mergeCommit?.oid}}));
  else if(restMerge) out({merged:true,sha:s.pr.mergeCommit?.oid});
  if(graphqlMerge) out({data:{mergePullRequest:{clientMutationId:null}}});
} else if(args.includes("graphql")&&args.some(arg=>arg.includes("disablePullRequestAutoMerge("))) {
  const record=JSON.parse(git(["show","refs/openclaw/pr-merge-outcomes/123:outcome.json"]));
  if(record.cancellation?.state!=="requested"||!args.includes("id="+s.pr.id)) fail("cancellation intent not retained before dispatch");
  s.cancellations++;
  if(s.cancellation==="rejected") fail("cancellation rejected");
  s.pr.autoMergeRequest=null;
  if(s.cancellation==="merged") {
    const parent=main();
    const landed=git(["commit-tree",git(["merge-tree","--write-tree",parent,s.pr.headRefOid]),"-p",parent],"Concurrent merge\\n");
    git(["push","-q","origin",landed+":refs/heads/main"]);
    s.pr.state="MERGED";s.pr.mergeCommit={oid:landed};
  }
  if(s.cancellation==="lost") fail("cancellation response lost");
  out({data:{disablePullRequestAutoMerge:{pullRequest:{id:s.pr.id}}}});
} else if(args.includes("graphql")&&args.some(arg=>arg.includes("addComment("))) {
  out({data:{addComment:{commentEdge:{node:{url:postComment(args.find(arg=>arg.startsWith("body="))?.slice(5))}}}}});
} else if(args.includes("graphql")) {
  s.reads++;
  if(s.unavailable) fail("metadata unavailable");
  if(s.invalid) {out({data:{repository:{}}});process.exit(0);}
  if(args.some(x=>x.includes("viewerMergeBodyText"))) {out({data:{repository:{pullRequest:{...s.pr,viewerMergeBodyText:s.pooledMergeBlocked&&!args.includes("--include")?"Pooled viewer body":s.previewBody,...(args.some(x=>x.includes("viewerMergeHeadlineText"))?{viewerMergeHeadlineText:s.previewHeadline}:{})}}}});}
  else {
    if(!args.includes("Cache-Control: max-age=0")) fail("missing independent fresh merge observation");
    if(args.find(arg=>arg.startsWith("query="))!==${JSON.stringify(landingSnapshotQuery)}) fail("landing snapshot query is not supported by the shipped Octopool shim");
    s.observationReads++;
    if(s.observationReads===2&&s.tamperCorrectionAtFinalReview) fs.appendFileSync(process.env.FIXTURE_REPO+"/.worktrees/pr-123/.local/correction-review.json","\\n");
    if(s.tamperMergeBody) {
      const local=process.env.FIXTURE_REPO+"/.worktrees/pr-123/.local/";
      for(const name of fs.readdirSync(local).filter(name=>name.startsWith("merge-body."))) fs.writeFileSync(local+name,"Tampered");
    }
    const step=s.observations.shift();
    if(step?.pr) Object.assign(s.pr,step.pr);
    if(step?.priorCi) Object.assign(s.priorCi,step.priorCi);
    if(step?.restUnseenSuite) s.restUnseenSuite=step.restUnseenSuite;
    if(step?.advanceSeconds) advanceClock(step.advanceSeconds);
    if(step?.main) git(["push","-q","--force","origin",step.main+":refs/heads/main"]);
    if(step?.advanceMain) advanceMain();
    if(step?.unavailable) fail("metadata unavailable");
    if(step?.invalid) {out({data:{repository:{}}});process.exit(0);}
    const {headRefName,...pr}=s.pr;if(s.drift&&s.reads%2===0) pr.baseRefName="changed";
    if(s.pr.state==="OPEN"&&s.graphqlMergeProjection) Object.assign(pr,s.graphqlMergeProjection);
    if(s.pooledMergeBlocked&&!args.includes("--include")) pr.mergeStateStatus="BLOCKED";
    const repository={...s.repoGraphql,ref:{target:{oid:step?.reportedMain??main()}},pullRequest:pr};
    out({data:{repository}});
    if(step?.tamperProviderCapture) {
      const local=process.env.FIXTURE_REPO+"/.worktrees/pr-123/.local/";
      for(const name of fs.readdirSync(local).filter(name=>/^merge-output\\..+\\.log$/.test(name)&&
        (step.tamperProviderCapture===true||step.tamperProviderCapture===name))) fs.appendFileSync(local+name,"changed\\n");
      s.providerCaptureTampered=true;
    }
    if(step?.advanceAfterRead) advanceMain();
  }
} else if(args.some(x=>x.includes("/comments"))) {
  if(args.includes("POST")) {
    out(postComment(args.find(x=>x.startsWith("body="))?.slice(5)));
  } else {
    if(!args.includes("Cache-Control: max-age=0")) fail("missing live comment header");
    s.issueCommentReads++;
    if(s.issueCommentReads===s.issueCommentsErrorAt) fail("comment API unavailable");
    out([s.comments]);
  }
} else if(args[0]==="api"&&args.some(arg=>arg.startsWith("repos/fixture/repo/commits?"))) {
  const query=new URL(args.find(arg=>arg.startsWith("repos/fixture/repo/commits?")),"https://github.com").searchParams;
  const commits=git(["rev-list","--max-count="+query.get("per_page"),query.get("sha")]).split("\\n");
  out(commits.map(oid=>({sha:oid,commit:{author:{name:git(["show","-s","--format=%an",oid]),email:git(["show","-s","--format=%ae",oid])}},author:{login:s.pr.author.login,type:"User"}})));
} else if(args.some(x=>x.includes("/commits/"))) {
  if(s.audit) fail("audit unavailable");
  out({parents:[{sha:s.auditParent||git(["rev-parse",s.pr.mergeCommit.oid+"^1"])}]});
} else fail("unexpected gh "+args.join(" "));
} finally { save(); }
`,
    );
    const gh = template.program("gh.cjs", ghPrograms.cli);
    const ghPreload = template.program("gh-preload.cjs", ghPrograms.preload);
    const shell = template.program(
      "invoke.sh",
      `${shellPreamble}
set -euo pipefail
script_parent_dir="$FIXTURE_SCRIPTS"
${workflowGitOwner}
${workflowSelectionOwner}
source "$script_parent_dir/lib/plain-gh.sh"
source "$script_parent_dir/pr-lib/worktree.sh"
source "$script_parent_dir/pr-lib/operation-lock.sh"
source "$script_parent_dir/pr-lib/common.sh"
source "$script_parent_dir/pr-lib/merge.sh"
source "$script_parent_dir/pr-lib/review.sh"
source "$script_parent_dir/pr-lib/gates.sh"
source "$script_parent_dir/pr-lib/prepare-core.sh"
repo_root() { printf '%s\\n' "$FIXTURE_REPO"; }
ensure_gh_api_auth() { :; }
verify_prep_branch_matches_prepared_head() { [ "$(command git rev-parse HEAD)" = "$2" ]; }
node() { if [[ "$1" == */watch-pr-ci.mjs ]]; then shift; command node "$FIXTURE_GH" watch "$@"; else command node "$@"; fi; }
pr_gh() {
  if [ "$1" = commit-authors ] || { [ "$1" = pr ] && [ "$2" = view ]; }; then pr_gh_run read "$@";
  else command node "$FIXTURE_GH" path "$@"; fi
}
pr_gh_plain() {
  if [ "$1" = repo-authority ] || [ "$1" = issue-comments ] || [ "$1" = writer-login ]; then
    pr_gh_run plain "$@"
  elif { [ "$1" = api ] && [[ " $* " == *" --input "* ]]; } ||
    { [ "$1" = pr ] && [ "$2" = view ]; } ||
    { [ "$FIXTURE_REAL_GH" = true ] && { [ "$1" = pr ] && { [ "$2" = checks ] || [ "$2" = merge ]; } || [[ " $* " == *" graphql "* ]]; }; }; then
    pr_gh_run "\${pr_gh_quota_route:-plain}" "$@"
  else
    command node "$FIXTURE_GH" direct "$@"
  fi
}
# Advance only the admission clock; operation lock timing stays native.
pr_merge_now() {
  local now; IFS= read -r now < "$FIXTURE_CLOCK"
  printf '%s\\n' "$now"
  printf '%s\\n' "$((now + FIXTURE_CLOCK_STEP))" > "$FIXTURE_CLOCK"
}
pr_merge_sleep() {
  local now; IFS= read -r now < "$FIXTURE_CLOCK"
  printf '%s\\n' "$((now + $1))" > "$FIXTURE_CLOCK"
  command node "$FIXTURE_GH" sleep "$1"
}
verify_crabbox_admin_merge_bypass() {
  [ "$(command jq -r .admin "$FIXTURE_STATE")" = true ] || return 1
  command jq --arg main "$(git --git-dir="$FIXTURE_REMOTE" rev-parse refs/heads/main)" '{mainSha:$main,finalMainSha:$main,crabboxCheckUrl:"fixture",ciGateUrl:"fixture"}' "$FIXTURE_STATE" > .local/merge-crabbox-bypass.json
}
# Fault the Git boundary, not the outcome owner: delay proof, crash after intent
# CAS, or reject later receipt writes. Successful object/ref operations are real.
pr_git() {
  if [ "$1" = merge-tree ] && [ "\${2:-}" = --write-tree ] &&
    [ "$(command jq -r --arg main "\${3:-}" '.mainProofDelaySeconds > 0 and (if .mainProofDelayMain == "" then .observationReads == .mainProofDelayAfterObservations else .mainProofDelayMain == $main end)' "$FIXTURE_STATE")" = true ]; then
    command node -e 'const fs=require("node:fs");const path=process.env.FIXTURE_STATE;const state=JSON.parse(fs.readFileSync(path,"utf8"));const clock=process.env.FIXTURE_CLOCK;const now=Number(fs.readFileSync(clock,"utf8"));state.mainProofDelayedAt=now;fs.writeFileSync(clock,String(now+state.mainProofDelaySeconds)+"\\n");state.mainProofDelaySeconds=0;fs.writeFileSync(path,JSON.stringify(state));'
  fi
  if [ "$1" = --no-lazy-fetch ] && [ "\${3:-}" = '--batch-check=%(objectname) %(objecttype)' ] &&
    [ -n "$(command jq -r .priorCi.localOnlyQueryFault "$FIXTURE_STATE")" ]; then
    local candidate; IFS= read -r candidate
    printf '%s missing\\n' "$candidate"
    [ "$(command jq -r .priorCi.localOnlyQueryFault "$FIXTURE_STATE")" != stderr ] || { echo 'permission denied' >&2; return 0; }
    return 128
  fi
  if [ "$1" = --no-lazy-fetch ] && [ "\${2:-}" = cat-file ] && [ "\${3:-}" = -e ] &&
    [ "\${4:-}" = "$(command jq -r .priorCi.localOnlyFailureOid "$FIXTURE_STATE")^{commit}" ]; then
    command jq -r .priorCi.localOnlyFailureStderr "$FIXTURE_STATE" >&2
    return 128
  fi
  if [ "$1" = --no-lazy-fetch ] &&
    [ "$(command jq -r .priorCi.unsupportedNoLazy "$FIXTURE_STATE")" = true ]; then return 129; fi
  if [[ " $* " == *" fetch "*" --no-write-fetch-head \${MERGE_REPO_URL:-unset} "* ]] &&
    [ "$(command jq -r .priorCi.revokeAdminOnMainFetch "$FIXTURE_STATE")" = true ]; then
    command git "$@" || return
    command node -e 'const fs=require("node:fs");const path=process.env.FIXTURE_STATE;const state=JSON.parse(fs.readFileSync(path,"utf8"));state.priorCi.membership="member";state.priorCi.revokeAdminOnMainFetch=false;state.priorCi.adminRevokedDuringMainFetch=true;fs.writeFileSync(path,JSON.stringify(state));'
    return
  fi
  if [ "\${3:-}" = commit-tree ] && command jq -e '.forkMetadataAtCandidate != null' "$FIXTURE_STATE" >/dev/null; then
    local candidate
    candidate=$(command git "$@") || return
    if ! command git show-ref --verify --quiet refs/openclaw/pr-merge-outcomes/123 &&
      command git show "$candidate:outcome.json" 2>/dev/null | command jq -e '.phase == "intent" and .accepted == false' >/dev/null; then
      command jq '.retentionSourceRepository += .forkMetadataAtCandidate | .retentionForkRepository += .forkMetadataAtCandidate | .forkMetadataAtCandidate = null' "$FIXTURE_STATE" > "$FIXTURE_STATE.next" && mv "$FIXTURE_STATE.next" "$FIXTURE_STATE" || return 1
    fi
    printf '%s\\n' "$candidate"
    return
  fi
  if [ "$1" = update-ref ] && [ "\${3-}" = refs/openclaw/pr-merge-outcomes/123 ]; then
    local crash
    crash=$(command jq -r 'if .forkMetadataAtIntent != null then "change-fork-at-intent" else .crash end' "$FIXTURE_STATE")
    if [ "$crash" = receipt ] && command git show-ref --verify --quiet "$3"; then return 1; fi
    if [ "$crash" = successor ]; then
      command git update-ref "$3" "$(printf 'successor\\n' | command git hash-object -w --stdin)"
    fi
    command git "$@" || return
    if [ "$crash" = change-fork-at-intent ]; then
      command node -e 'const fs=require("node:fs");const file=process.env.FIXTURE_STATE;const s=JSON.parse(fs.readFileSync(file,"utf8"));Object.assign(s.retentionSourceRepository,s.forkMetadataAtIntent);Object.assign(s.retentionForkRepository,s.forkMetadataAtIntent);s.forkMetadataAtIntent=null;fs.writeFileSync(file,JSON.stringify(s));'
    fi
    if [ "$crash" = capture ]; then
      local attempt
      attempt=$(command git show "$4:outcome.json" | command jq -r .attempt)
      ln -s "$FIXTURE_ROOT/capture-target" ".local/merge-output.$attempt.log"
    fi
    if [ "$crash" = intent ]; then kill -KILL "$$"; fi
    return
  fi
  command git "$@"
}
export FIXTURE_LEADER="$$"
case "\${FIXTURE_MAINTENANCE:-}" in
  gc) gc_pr_worktrees false 123; exit $? ;;
  finalized) gc_finalized_task true 123 "$FIXTURE_REPO/.worktrees/pr-123" "$FIXTURE_HEAD" fixture "" 0; exit $? ;;
esac
acquire_pr_operation_lock 123
begin_pr_operation_validation_phase
if [ "$FIXTURE_WORKFLOW_BINDING" = true ]; then
  GIT_EXEC=$(command -v git)
  canonical_repo_root="$FIXTURE_REPO"
  PR_WORKFLOW_PR=123
  binding=$(pr_batch_wrapper_git workflow-read "$canonical_repo_root" 123)
  IFS=$'\\t' read -r PR_WORKFLOW_BINDING_OID PR_WORKFLOW_SOURCE_REVISION <<< "$binding"
  PR_WORKFLOW_SOURCE_REVISION="\${PR_WORKFLOW_SOURCE_REVISION:-\${FIXTURE_WORKFLOW_INITIAL_SOURCE:-$FIXTURE_BASE}}"
  PR_WORKFLOW_BINDING_OID=$(pr_batch_wrapper_git workflow-admit "$canonical_repo_root" 123 "$PR_WORKFLOW_SOURCE_REVISION" "$PR_WORKFLOW_BINDING_OID")
  if [ "\${14:-false}" = true ]; then
    PR_WORKFLOW_RECOVERY_OUTCOME="$2"
    PR_WORKFLOW_RECOVERY_HEAD="$3"
    PR_WORKFLOW_RECOVERY_ACTION=merge
    [ "$7" != true ] || PR_WORKFLOW_RECOVERY_ACTION=cancel-auto
    PR_WORKFLOW_ADMISSION=0
    selection_mode=workflow-recovery-select
    if [ -z "$2" ]; then PR_WORKFLOW_ADMISSION=1; selection_mode=workflow-admission-select; fi
    binding=$(pr_batch_wrapper_git "$selection_mode" "$canonical_repo_root" 123 "$2" "$3" refs/remotes/origin/main "" "$PR_WORKFLOW_RECOVERY_ACTION")
    IFS=$'\\t' read -r PR_WORKFLOW_BINDING_OID PR_WORKFLOW_SOURCE_REVISION <<< "$binding"
    PR_WORKFLOW_BOOTSTRAP=0
    PR_WORKFLOW_TRUST_ANCHOR=refs/remotes/origin/main
    original_scripts="$script_parent_dir"
    script_parent_dir="$FIXTURE_WORKFLOW_DIRECTORY/scripts"
    hold_pr_workflow_selection "$PR_WORKFLOW_SOURCE_REVISION" "$FIXTURE_WORKFLOW_DIRECTORY"
    [ -z "\${FIXTURE_WORKFLOW_AFTER_HOLD:-}" ] || source "$FIXTURE_WORKFLOW_AFTER_HOLD"
    pr_batch_wrapper_git workflow-context-read "$canonical_repo_root" 123 "$$" "$PPID" "$2" "$3" "$PR_WORKFLOW_ADMISSION" "" "$PR_WORKFLOW_RECOVERY_ACTION" >/dev/null
    admit_pr_workflow_binding 123
    script_parent_dir="$original_scripts"
  fi
fi
if [ "\${FIXTURE_MAINTENANCE:-}" = stale ]; then
  enter_worktree 123
elif [ -n "\${FIXTURE_DISPATCH_BODY:-}" ]; then
  MERGE_REPO=$(jq -c .repo "$FIXTURE_STATE")
  MERGE_REPO_HOST=github.com
  MERGE_OUTCOME_REF=refs/openclaw/pr-merge-outcomes/123
  MERGE_OUTCOME_OID=$(git rev-parse "$MERGE_OUTCOME_REF")
  MERGE_OUTCOME_RECORD=$(git show "$MERGE_OUTCOME_OID:outcome.json")
  observation=$(merge_read observe 123)
  MERGE_OBSERVATION=$(merge_outcome_normalize "$observation" 123)
  body=$(snapshot_merge_body "$FIXTURE_DISPATCH_BODY")
  merge_outcome_dispatch_async 123 "$(jq -r .pr.headRefOid "$FIXTURE_STATE")" "$body"
elif [ "\${9:-}" = verify ]; then
  merge_verify 123 '{"replacementHead":"","autoMergeRequested":false,"qualifiedRefusal":false,"observation":null}'
elif [ -n "\${5:-}" ]; then
  merge_complete 123 "$5"
else
  merge_run 123 "\${1:-false}" "\${2:-}" "\${3:-}" "\${4:-}" "\${6:-}" "\${7:-false}" "\${8:-}" "\${10:-}" "\${11:-false}" "\${12:-}" "\${13:-}" "\${FIXTURE_RETAIN_RESOURCES:-false}"
fi
`,
      true,
    );
    const { bin } = template;
    // The fixture isolates its environment; carry the test runner's Node 24
    // shutdown policy through shell-launched helpers as well as the supervisor.
    template.program(
      "bin/node",
      `#!/bin/sh\nexec "$FIXTURE_NODE" ${nodeArgs.map((arg) => JSON.stringify(arg)).join(" ")} "$@"\n`,
      true,
    );
    template.program("bin/gh", '#!/bin/sh\nexec node "$FIXTURE_GH" direct "$@"\n', true);
    const tracePath = join(root, "git.trace.jsonl");
    let env = {
      ...gitEnv,
      PATH: `${bin}:${gitEnv.PATH}`,
      TMPDIR: root,
      // Reuse compiled owner modules across native children, never mutable fixture state.
      NODE_COMPILE_CACHE: template.compileCache,
      NODE_OPTIONS: `--require ${JSON.stringify(ghPreload)}`,
      FIXTURE_STATE: statePath,
      FIXTURE_CLOCK: clockPath,
      FIXTURE_ROOT: root,
      FIXTURE_REPO: repo,
      FIXTURE_REMOTE: remote,
      FIXTURE_FORK_REMOTE: join(root, "fork.git"),
      FIXTURE_SCRIPTS: scripts,
      FIXTURE_GH: gh,
      FIXTURE_GH_BIN: join(bin, "gh"),
      FIXTURE_NODE: nodeExecutable,
      FIXTURE_BASE: base,
      FIXTURE_HEAD: head,
      FIXTURE_MAINTENANCE: "",
      FIXTURE_RETAIN_RESOURCES: "false",
      FIXTURE_WORKFLOW_BINDING: "false",
      FIXTURE_DISPATCH_BODY: "",
      OPENCLAW_PR_MERGE_METHOD: "squash",
      OPENCLAW_PR_STRICT_DRIFT: "",
      GIT_TRACE2_EVENT: promisor ? tracePath : undefined,
    };
    const run = (
      auto = false,
      cwd = repo,
      method = "squash",
      recoveryOid = "",
      replacementHead = "",
      bodyPath = "",
      completionOid = "",
      legacyDirectory = "",
      cancelAuto = false,
      refusalDirectory = "",
      verifyOnly = false,
      adminEvidence = "",
      confirmedAdmin = false,
      mergedHead = "",
      observedHead = "",
      currentWorkflow = false,
    ) => {
      const result = spawnSync(
        nodeExecutable,
        [
          ...nodeArgs,
          join(scripts, "pr-lib/process-group-runner.mjs"),
          repo,
          shell,
          String(auto),
          recoveryOid,
          replacementHead,
          bodyPath,
          completionOid,
          legacyDirectory,
          String(cancelAuto),
          refusalDirectory,
          verifyOnly ? "verify" : "",
          adminEvidence,
          String(confirmedAdmin),
          mergedHead,
          observedHead,
          String(currentWorkflow),
        ],
        {
          cwd,
          env: {
            ...env,
            FIXTURE_REAL_GH: String(Boolean(state().quotaAt || state().restReadFailure)),
            FIXTURE_CLOCK_STEP: String(state().clockStep),
            OPENCLAW_PR_MERGE_METHOD: method,
            OPENCLAW_PR_STRICT_DRIFT: state().strictDrift ? "1" : "",
          },
          encoding: "utf8",
          timeout: 20_000,
        },
      );
      return { ...result, output: result.stdout + result.stderr };
    };
    const recover = () => {
      const read = spawnSync("git", ["rev-parse", "--verify", lockRef], {
        cwd: repo,
        env: gitEnv,
        encoding: "utf8",
      });
      if (read.status !== 0) {
        return false;
      }
      const oid = read.stdout.trim();
      const owner = git(["cat-file", "blob", oid]);
      const pgid = Number(/^pgid=(\d+)$/m.exec(owner)?.[1]);
      expect(() => process.kill(-pgid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      const result = spawnSync(
        "bash",
        [
          "-c",
          'set -euo pipefail; source "$1"; repo_root() { pwd; }; recover_pr_operation_lock 123 "$2" --confirmed-no-running-tools',
          "recover",
          join(scripts, "pr-lib/operation-lock.sh"),
          oid,
        ],
        { cwd: repo, env: gitEnv, encoding: "utf8" },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return true;
    };
    const advance = (owner = "after\n", sibling = "advanced\n") => {
      const parent = git(["--git-dir=" + remote, "rev-parse", "main"]);
      // Same-tree main advances must not become source commits within one clock second.
      const next = commit(tree(owner, sibling), [parent], "Main advance\n");
      git(["push", "-q", "origin", next + ":refs/heads/main"]);
      return next;
    };
    const replacePreparedHead = () => {
      const main = advance("conflicting main\n", "stable\n");
      const replacement = commit(tree("reviewed replacement\n"), [main]);
      git(["-C", worktree, "checkout", "-B", "pr-123-prep", replacement]);
      git([
        "push",
        "-q",
        "--force",
        "origin",
        `${replacement}:refs/pull/123/head`,
        `${replacement}:refs/heads/topic`,
      ]);
      prepare(replacement, main);
      const next = state();
      next.pr.headRefOid = replacement;
      save(next);
      return replacement;
    };
    const ordinaryRead = () =>
      JSON.parse(
        execFileSync(
          nodeExecutable,
          [...nodeArgs, gh, "path", "pr", "view", "123", "--json", "state,headRefOid,mergeCommit"],
          { cwd: repo, env, encoding: "utf8" },
        ),
      );
    const record = () => JSON.parse(git(["show", outcomeRef + ":outcome.json"]));
    const captures = () =>
      readdirSync(join(worktree, ".local"))
        .filter((name) => /^merge-output(?:\..+)?\.log$/.test(name))
        .toSorted()
        .map((name) => [name, readFileSync(join(worktree, ".local", name), "utf8")] as const);
    const setPrivacyProvenance = (rewrite: string | null, access: string | null) => {
      const path = join(worktree, ".local/prep.env");
      let contents = readFileSync(path, "utf8");
      contents = contents.replace(
        /^PREP_REPLACED_HOSTED_ANCESTRY=.*\n/mu,
        rewrite === null ? "" : `PREP_REPLACED_HOSTED_ANCESTRY=${rewrite}\n`,
      );
      contents = contents.replace(
        /^PREP_AUTHOR_ACCESS=.*\n/mu,
        access === null ? "" : `PREP_AUTHOR_ACCESS=${access}\n`,
      );
      writeFileSync(path, contents);
    };
    return {
      root,
      repo,
      remote,
      worktree,
      base,
      head,
      sourceCommits,
      git,
      tree,
      commit,
      state,
      save,
      run,
      checkpointExecutionEnvironment: () => {
        // Cached files and their execution controls form one completed setup.
        // Restoring only files leaves hooks pointing into a removed test root.
        const checkpoint = { ...env };
        return () => {
          env = { ...checkpoint };
        };
      },
      retain: (...args: Parameters<typeof run>) => {
        env.FIXTURE_RETAIN_RESOURCES = "true";
        try {
          return run(...args);
        } finally {
          env.FIXTURE_RETAIN_RESOURCES = "false";
        }
      },
      maintenance: (kind: "gc" | "finalized" | "stale") => {
        env.FIXTURE_MAINTENANCE = kind;
        try {
          return run();
        } finally {
          env.FIXTURE_MAINTENANCE = "";
        }
      },
      dispatchAsync: (bodyPath: string) => {
        env.FIXTURE_DISPATCH_BODY = bodyPath;
        try {
          return run();
        } finally {
          env.FIXTURE_DISPATCH_BODY = "";
        }
      },
      rest: (args: string[], input = "") => {
        const result = spawnSync(
          nodeExecutable,
          [...nodeArgs, join(scripts, "pr-lib/merge-rest.mjs"), ...args],
          { cwd: repo, env, input, encoding: "utf8" },
        );
        return { ...result, output: result.stdout + result.stderr };
      },
      traceGit: () => {
        env.GIT_TRACE2_EVENT = tracePath;
      },
      fork: () => {
        const fork = env.FIXTURE_FORK_REMOTE;
        git(["init", "-q", "--bare", fork]);
        git(["push", "-q", fork, `${head}:refs/heads/topic`]);
        git(["config", `url.file://${fork}.insteadOf`, "https://github.com/fork/repo.git"]);
        const next = state();
        next.retentionSourceRepository = { ...next.retentionForkRepository };
        save(next);
        return fork;
      },
      bindWorkflow: () => {
        env.FIXTURE_WORKFLOW_BINDING = "true";
      },
      workflowSource: (source: string, directory: string) => {
        Object.assign(env, {
          FIXTURE_WORKFLOW_INITIAL_SOURCE: source,
          FIXTURE_WORKFLOW_DIRECTORY: directory,
        });
      },
      workflowAfterHold: (hook: string) => {
        Object.assign(env, { FIXTURE_WORKFLOW_AFTER_HOLD: hook });
      },
      useScripts: (directory: string) => {
        env.FIXTURE_SCRIPTS = directory;
      },
      verifyPriorCi: (path: string) => {
        const result = spawnSync(
          nodeExecutable,
          [
            ...nodeArgs,
            join(scripts, "pr-lib/merge-prior-ci.mjs"),
            "verify",
            path,
            "fixture/repo",
            "123",
            head,
            state().operator,
            git(["--git-dir=" + remote, "rev-parse", "refs/heads/main"]),
          ],
          { cwd: worktree, env, encoding: "utf8" },
        );
        return { ...result, output: result.stdout + result.stderr };
      },
      adminPriorCi: (path: string, confirmed = true, recoveryOid = "", replacementHead = "") =>
        run(
          false,
          repo,
          "squash",
          recoveryOid,
          replacementHead,
          "",
          "",
          "",
          false,
          "",
          false,
          path,
          confirmed,
        ),
      complete: (oid: string) => run(false, repo, "squash", "", "", "", oid),
      verify: () => run(false, repo, "squash", "", "", "", "", "", false, "", true),
      cancel: (oid: string, observedHead = "") =>
        run(
          false,
          repo,
          "squash",
          oid,
          "",
          "",
          "",
          "",
          true,
          "",
          false,
          "",
          false,
          "",
          observedHead,
        ),
      acceptHeadDrift: (oid: string, mergedHead: string) =>
        run(false, repo, "squash", oid, "", "", "", "", false, "", false, "", false, mergedHead),
      recover,
      advance,
      record,
      captures,
      setPrivacyProvenance,
      prepare,
      replacePreparedHead,
      ordinaryRead,
      trace: () =>
        readFileSync(tracePath, "utf8")
          .trim()
          .split("\n")
          .map((line): { event: string; sid: string; argv?: string[] } => JSON.parse(line)),
    };
  }

  function expectNoProbeFetch(trace: ReturnType<ReturnType<typeof fixture>["trace"]>) {
    const probes = trace.filter(
      (event) =>
        event.event === "start" &&
        event.argv?.some((arg) => ["cat-file", "show", "merge-base"].includes(arg)),
    );
    expect(probes.length).toBeGreaterThan(0);
    expect(
      trace.filter(
        (event) =>
          event.event === "child_start" &&
          event.argv?.includes("fetch") &&
          probes.some((probe) => probe.sid === event.sid),
      ),
    ).toEqual([]);
  }

  function createLegacyRefusal(f: ReturnType<typeof fixture>) {
    const directory = join(f.root, "legacy-evidence");
    mkdirSync(directory);
    const capture = `X Pull request fixture/repo#123 is not mergeable: the merge commit cannot be cleanly created.
To have the pull request merged after all the requirements have been met, add the \`--auto\` flag.
Run the following to resolve the merge conflicts locally:
  gh pr checkout 123 && git fetch origin main && git merge origin/main
`;
    writeFileSync(join(f.worktree, ".local/merge-output.log"), capture);
    const files = Object.fromEntries(
      ["merge-output.log", "prep.env", "prep.md", "gates.env"].map((name) => {
        const contents = readFileSync(join(f.worktree, ".local", name), "utf8");
        writeFileSync(join(directory, name), contents);
        return [name, contents];
      }),
    );
    return {
      directory,
      files,
      oid: f.git(["hash-object", "--no-filters", join(directory, "merge-output.log")]),
    };
  }

  function reconciledMergeAfterCleanup(admin = false) {
    const f = fixture();
    f.save({ ...f.state(), mode: "applied-open", admin, gates: admin ? "fail" : "pass" });
    expect(f.run().status).toBe(1);
    f.recover();
    const landed = f.git(["--git-dir=" + f.remote, "rev-parse", "main"]);
    f.save({
      ...f.state(),
      pr: { ...f.state().pr, state: "MERGED", mergeCommit: { oid: landed } },
    });
    const reconciled = f.run();
    expect(reconciled.status, reconciled.output).toBe(0);
    expect(f.record().phase).toBe("merged");
    expect(f.state().posts).toBe(0);
    f.git(["worktree", "remove", "--force", f.worktree]);
    f.git(["branch", "-D", "pr-123-prep", "pr-123", "topic"]);
    f.git(["push", "-q", "origin", ":refs/heads/topic"]);
    return f;
  }

  return {
    fixture,
    reuseCompletedSetup,
    expectNoProbeFetch,
    createLegacyRefusal,
    reconciledMergeAfterCleanup,
    outcomeRef,
    lockRef,
    describePosix,
    unknownProjection,
    supportsNoLazyFetch,
    scripts,
    nodeExecutable,
    gitEnv,
  };
}
