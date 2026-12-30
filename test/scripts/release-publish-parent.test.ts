import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sha = "a".repeat(40);
const target = "b".repeat(40);
const repo = "openclaw/openclaw";
const tag = "v2026.9.6";
const clawhub = "plugin-clawhub-release.yml";
const bootstrap = "plugin-clawhub-new.yml";
const coreNpm = "openclaw-npm-release.yml";
const url = (id: number) => `https://github.com/${repo}/actions/runs/${id}`;
const workflow = parse(readFileSync(".github/workflows/openclaw-release-publish.yml", "utf8")) as {
  jobs: { publish: { steps: { name: string; run?: string; env?: Record<string, string> }[] } };
};
const step = (name: string) => workflow.jobs.publish.steps.find((entry) => entry.name === name)!;
const source =
  'source "$GITHUB_WORKSPACE/.release-harness/scripts/lib/release-publish-children.sh"\n';
const dispatch = (name = clawhub) =>
  `${source}${name.startsWith("plugin-clawhub-") ? `require_clawhub_dispatch_available main ${name}` : `sweep_superseded_children ${name}`}\ndispatch_workflow_at_ref main "$PARENT_WORKFLOW_SHA" ${name}`;
const childWorkflow = (name: string, parent = "80/1") => ({
  path: `.github/workflows/${name}`,
  display_title: `${name} [${tag}] publish parent=${parent}`,
});

function child(overrides: Record<string, unknown> = {}) {
  return {
    id: 91,
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    actor: { login: "github-actions[bot]" },
    event: "workflow_dispatch",
    ...childWorkflow(clawhub),
    head_branch: "main",
    created_at: "2026-09-24T00:00:00Z",
    status: "waiting",
    jobs: [{ name: "publish", status: "waiting" }],
    ...overrides,
  };
}

type Job = { name: string; status: string; conclusion: string | null };
type RunState = { status: string; conclusion?: string; jobs: Job[] };

const job = (name: string, conclusion: string | null, status = "completed"): Job => ({
  name,
  status,
  conclusion,
});
const previewFailed = job("preview_plugin_pack (featherless, ...)", "failure");
const previewPassed = job("preview_plugin_pack (featherless, ...)", "success");
const publish = (conclusion: string | null, status = "completed") =>
  job("Publish plugin npm package (@openclaw/featherless)", conclusion, status);
const active = (preview: Job, publisherStatus: string): RunState => ({
  status: "in_progress",
  jobs: [preview, publish(null, publisherStatus)],
});
const terminal = (conclusion: string, ...jobs: Job[]): RunState => ({
  status: "completed",
  conclusion,
  jobs,
});
const failedBeforePublish: RunState[] = [
  active(previewFailed, "waiting"),
  terminal("failure", previewFailed, publish("skipped")),
];
const succeeded: RunState[] = [
  active(previewPassed, "in_progress"),
  terminal("success", previewPassed, publish("success")),
];

type Fixture = {
  runs?: Record<string, RunState[]>;
  readFailure?: { count: number; message: string };
  children?: ReturnType<typeof child>[];
  parent?: Record<string, unknown>;
  cancelStates?: string[];
  rejectFails?: boolean;
  cancelFails?: boolean;
  capped?: boolean;
  completedBeforeSweep?: boolean;
  registry?: (Record<string, unknown> | null)[];
  tarball?: number[];
  ledger?: ({ status: string; conclusion?: string } | number)[];
  dispatchFails?: boolean;
  dispatchFailAt?: number;
  dispatchResponse?: Record<string, unknown> | string;
  verificationSha?: string;
  sleepSeconds?: number;
  harness?: string;
};
type Call = { binary: string; args: string[]; body?: string; ledgerToken: boolean };
const noops = (...names: string[]) => names.map((name) => `${name}() { :; }`).join("\n");
const ledgerStates = (...states: string[]) =>
  states.map((state) =>
    ["success", "failure"].includes(state)
      ? { status: "completed", conclusion: state }
      : { status: state },
  );

function fixture(config: Fixture = {}) {
  const root = tempDirs.make("release-publish-parent-");
  const harness = join(root, ".release-harness/scripts/lib");
  mkdirSync(harness, { recursive: true });
  mkdirSync(join(root, "bin"));
  for (const file of ["calls", "summary", "output", "env"]) {
    writeFileSync(join(root, file), "");
  }
  writeFileSync(join(root, "state.json"), JSON.stringify({ cancelled: {} }));
  writeFileSync(
    join(root, "plugin-npm-dispatch-args"),
    ["-f", "publish_scope=all-publishable", "-f", `ref=${target}`, ""].join("\0"),
  );
  writeFileSync(
    join(harness, "release-publish-children.sh"),
    `source "$HELPER_SCRIPT"\nunset SECONDS; SECONDS=0\nsleep() { SECONDS=$((SECONDS + ${config.sleepSeconds ?? "$1"})); }\n${config.harness ?? ""}\n`,
  );
  const fake = `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(os.environ['FIXTURE_ROOT'])
config = json.loads(${JSON.stringify(JSON.stringify(config))})
args = sys.argv[1:]
binary = Path(sys.argv[0]).name
state = json.loads((root / 'state.json').read_text())
def save(): (root / 'state.json').write_text(json.dumps(state))
def advance(key, values):
    index = state.get(key, 0)
    state[key] = index + 1
    save()
    return values[min(index, len(values) - 1)]
def value(key): return args[args.index(key) + 1]
def emit(data): print(json.dumps(data))
def event(line):
    state.setdefault('events', []).append(line)
    save()
def fail(message, code=1):
    print(message, file=sys.stderr)
    sys.exit(code)
endpoint = next((arg for arg in args if arg.startswith('repos/')), '')
post = 'POST' in args
body = sys.stdin.read() if '--input' in args else None
with (root / 'calls').open('a') as calls:
    calls.write(json.dumps(dict(binary=binary, args=args, body=body, ledgerToken=os.environ.get('GH_TOKEN') == 'fixture-ledger')) + '\\n')
children = config.get('children', [])
def parent(run_id):
    return dict(id=int(run_id), repository=dict(full_name='${repo}'), head_repository=dict(full_name='${repo}'), event='workflow_dispatch', path='.github/workflows/openclaw-release-publish.yml', run_attempt=2 if run_id == '100' else 1, status='in_progress' if run_id == '100' else 'completed', conclusion=None if run_id == '100' else 'failure', run_started_at='2026-09-24T01:00:00Z') | config.get('parent', {})
if binary == 'curl' and args[-1] == 'https://registry.npmjs.org/openclaw/-/openclaw-2026.9.6.tgz':
    print(advance('tarball', config.get('tarball') or [206]))
elif binary == 'curl':
    doc = advance('registry', config.get('registry') or [None])
    if doc is None: fail('registry unavailable', 22)
    emit(doc)
elif args[:2] == ['run', 'list']:
    matches = [run for run in children if run['path'].endswith('/' + value('--workflow')) and run['status'] == value('--status') and ('--branch' not in args or value('--branch') == run['head_branch']) and not state['cancelled'].get(str(run['id']))]
    emit([{}] * 1000 if config.get('capped') else [dict(databaseId=run['id'], displayTitle=run['display_title'], headBranch=run['head_branch'], url='https://github.com/${repo}/actions/runs/' + str(run['id']), createdAt=run['created_at']) for run in matches])
elif args[:2] == ['run', 'view']:
    run_id = args[args.index('--repo') + 2]
    fields = value('--json')
    if fields == 'headSha,url' and state.get('dispatched'):
        state.setdefault('beforeVerification', []).append({name: (root / name).read_text() for name in ['output', 'env', 'summary']})
        save()
        if 'verificationSha' in config:
            emit(dict(headSha=config['verificationSha'], url='https://github.com/${repo}/actions/runs/' + run_id))
            sys.exit(0)
    timeline = config.get('runs', {}).get(run_id)
    if timeline is not None:
        if fields == 'status,url,updatedAt':
            failure = config.get('readFailure')
            if failure:
                state['reads'] = state.get('reads', 0) + 1
                event('read ' + str(state['reads']))
                if state['reads'] <= failure['count']: fail(failure['message'], 7)
            state['index:' + run_id] = state.get('index:' + run_id, -1) + 1
            current = timeline[min(state['index:' + run_id], len(timeline) - 1)]
            event('observed ' + run_id + ' ' + current['status'])
            emit(dict(status=current['status'], url='https://github.com/${repo}/actions/runs/' + run_id, updatedAt='T' + str(state['index:' + run_id])))
        else:
            current = timeline[min(max(state.get('index:' + run_id, 0), 0), len(timeline) - 1)]
            if fields == 'jobs':
                if '--jq' not in args: emit(dict(jobs=current['jobs']))
                elif value('--jq') == '.jobs': emit(current['jobs'])
                else: print('')
            elif fields == 'headSha,url': emit(dict(headSha='${sha}', url='https://github.com/${repo}/actions/runs/' + run_id))
            elif fields == 'conclusion,url,createdAt,updatedAt': emit(dict(conclusion=current.get('conclusion'), url='https://github.com/${repo}/actions/runs/' + run_id, createdAt='2026-09-23T20:00:00Z', updatedAt='2026-09-23T20:05:00Z'))
            else: fail('Unexpected view: ' + json.dumps(args))
    elif fields == 'headSha,url': emit(dict(headSha='${sha}', url='${url(92)}'))
    else: emit(dict(jobs=next((run['jobs'] for run in children if str(run['id']) == run_id), [])))
elif args[:2] == ['run', 'cancel']:
    if config.get('cancelFails'): fail('HTTP 403')
    run_id = args[args.index('--repo') + 2]
    state['cancelled'][run_id] = True
    if config.get('runs'): event('cancel ' + run_id)
    save()
elif endpoint.endswith('/pending_deployments'):
    if post and config.get('rejectFails'): fail('HTTP 403')
    emit({} if post else [dict(environment=dict(id=7))])
elif endpoint.endswith('/dispatches'):
    state['dispatchCount'] = state.get('dispatchCount', 0) + 1
    save()
    if config.get('dispatchFails') or config.get('dispatchFailAt') == state['dispatchCount']: fail('HTTP 502')
    state['dispatched'] = True
    save()
    response = config.get('dispatchResponse', dict(workflow_run_id=91 + state['dispatchCount'], html_url='https://github.com/${repo}/actions/runs/' + str(91 + state['dispatchCount'])))
    if isinstance(response, str): print(response)
    else: emit(response)
elif '/commits/' in endpoint: print('${sha}')
elif '/actions/runs/' in endpoint:
    run_id = endpoint.split('/')[-1]
    if run_id in config.get('runs', {}): emit(config['runs'][run_id][0])
    elif endpoint.startswith('repos/openclaw/releases/'):
        response = advance('ledger', config.get('ledger', [dict(status='completed', conclusion='success')]))
        if isinstance(response, int): fail('gh: read failed (HTTP ' + str(response) + ')')
        emit(response)
    else:
        run = next((run for run in children if str(run['id']) == run_id), None)
        if run is None: emit(dict(status='waiting') if run_id == '92' and state.get('dispatched') else parent(run_id))
        else:
            status = advance('poll:' + run_id, config.get('cancelStates', ['waiting', 'completed'])) if state['cancelled'].get(run_id) else 'completed' if config.get('completedBeforeSweep') else run['status']
            emit(run | dict(status=status))
else: fail('Unexpected call: ' + json.dumps(args))
`;
  for (const bin of ["gh", "curl"]) {
    writeFileSync(join(root, "bin", bin), fake, { mode: 0o755 });
  }
  return {
    run(command: string, env: NodeJS.ProcessEnv = {}) {
      const result = spawnSync("bash", ["-c", command], {
        encoding: "utf8",
        timeout: 15_000,
        env: {
          PATH: `${join(root, "bin")}:${process.env.PATH}`,
          FIXTURE_ROOT: root,
          HELPER_SCRIPT: resolve("scripts/lib/release-publish-children.sh"),
          GITHUB_WORKSPACE: root,
          RUNNER_TEMP: root,
          GITHUB_STEP_SUMMARY: join(root, "summary"),
          GITHUB_OUTPUT: join(root, "output"),
          GITHUB_ENV: join(root, "env"),
          CHILD_WORKFLOW_REF: "release-publish/aaaaaaaaaaaa-100",
          PARENT_WORKFLOW_BRANCH: "release-publish/aaaaaaaaaaaa-100",
          PARENT_WORKFLOW_FULL_REF: "refs/tags/release-publish/aaaaaaaaaaaa-100",
          PLUGIN_PUBLISH_SCOPE: "all-publishable",
          PLUGINS: "",
          PREPARED_PLUGINS: "",
          QUALIFIED_PLUGIN_NPM: "",
          CLAWHUB_ONLY: "false",
          GITHUB_REF: "refs/tags/release-publish/aaaaaaaaaaaa-100",
          GITHUB_REPOSITORY: repo,
          GITHUB_RUN_ID: "100",
          GITHUB_RUN_ATTEMPT: "2",
          PARENT_WORKFLOW_SHA: sha,
          RELEASE_TAG: tag,
          TARGET_SHA: target,
          RELEASE_NPM_DIST_TAG: "latest",
          ...env,
        },
      });
      const calls = readFileSync(join(root, "calls"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Call);
      const state: {
        events?: string[];
        beforeVerification?: { output: string; env: string; summary: string }[];
      } = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
      return {
        ...result,
        calls,
        summary: readFileSync(join(root, "summary"), "utf8"),
        outputs: readFileSync(join(root, "output"), "utf8"),
        savedEnv: readFileSync(join(root, "env"), "utf8"),
        events: state.events ?? [],
        beforeVerification: state.beforeVerification ?? [],
      };
    },
  };
}

const isDispatch = (call: Call) => call.args.some((arg) => arg.endsWith("/dispatches"));
const isCancel = (call: Call) => call.args[1] === "cancel";
type Result = ReturnType<ReturnType<typeof fixture>["run"]>;
const cancellations = (result: Result) =>
  result.calls.filter(isCancel).map((call) => call.args.at(-1));

function childFixture(runs: Record<string, RunState[]>, readFailure?: Fixture["readFailure"]) {
  return {
    run(command: string) {
      const result = fixture({
        runs,
        readFailure,
        sleepSeconds: 0,
        harness: `${noops("verify_release_tag_target")}
cleanup_clawhub_children() { echo cleanup >> "$GITHUB_OUTPUT"; }`,
      }).run(command, {
        CHILD_PLUGIN_NPM_RUN_ID: "91",
        PUBLISH_OPENCLAW_NPM: "false",
      });
      return { ...result, dispatches: result.calls.filter(isDispatch) };
    },
  };
}

describe("accepted publish child identity", () => {
  const roles = [
    ["plugin-npm-release.yml", "plugin_npm_run_id", "CHILD_PLUGIN_NPM_RUN_ID"],
    [clawhub, "plugin_clawhub_run_id", "RELEASE_CLAWHUB_RUN_ID"],
    [bootstrap, "plugin_clawhub_bootstrap_run_id", "RELEASE_CLAWHUB_BOOTSTRAP_RUN_ID"],
    [coreNpm, "openclaw_npm_run_id", "CHILD_OPENCLAW_NPM_RUN_ID"],
  ];

  it.each(roles)(
    "records %s before verification and tolerates missing browser metadata",
    (name, outputKey, envKey) => {
      const result = fixture({ dispatchResponse: { workflow_run_id: 92 } }).run(
        `${source}run_id="$(dispatch_workflow_at_ref main "$PARENT_WORKFLOW_SHA" ${name})"; echo "$run_id"`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("92");
      expect(result.beforeVerification).toEqual([
        {
          output: `${outputKey}=92\n`,
          env: `${envKey}=92\n`,
          summary: expect.stringContaining(`accepted run \`92\` from \`main\` (${url(92)})`),
        },
      ]);
      expect(result.stderr).toContain(`Dispatched ${name} from main at ${sha}: ${url(92)}`);
      expect(result.calls.filter(isDispatch)).toHaveLength(1);
    },
  );

  it.each(roles)(
    "retains %s without granting approval when SHA verification fails",
    (name, outputKey, envKey) => {
      const result = fixture({ verificationSha: target }).run(
        `${source}run_id="$(dispatch_workflow_at_ref main "$PARENT_WORKFLOW_SHA" ${name})"\ndispatch_workflow_at_ref main "$PARENT_WORKFLOW_SHA" ${coreNpm}`,
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.outputs).toBe(`${outputKey}=92\n`);
      expect(result.savedEnv).toBe(`${envKey}=92\n`);
      expect(result.beforeVerification[0]?.output).toBe(result.outputs);
      expect(result.beforeVerification[0]?.env).toBe(result.savedEnv);
      expect(result.beforeVerification[0]?.summary).toContain(url(92));
      expect(result.stderr).toContain(`expected ${sha}`);
      expect(result.calls.filter(isDispatch)).toHaveLength(1);
      expect(result.calls.some((call) => call.args.includes("state=approved"))).toBe(false);
      expect(cancellations(result)).toEqual(["92"]);
    },
  );

  it("keeps a known child through exhausted SHA propagation reads", () => {
    const result = fixture({ verificationSha: "" }).run(dispatch(coreNpm));
    expect(result.status, result.stderr).toBe(1);
    expect(result.outputs).toBe("openclaw_npm_run_id=92\n");
    expect(result.savedEnv).toBe("CHILD_OPENCLAW_NPM_RUN_ID=92\n");
    expect(result.beforeVerification).toHaveLength(12);
    expect(result.beforeVerification.every(({ output }) => output === result.outputs)).toBe(true);
    expect(result.calls.filter(isDispatch)).toHaveLength(1);
  });

  it.each<Fixture>([
    { dispatchFails: true },
    { dispatchResponse: "not JSON" },
    { dispatchResponse: { html_url: url(92) } },
  ])("holds unknown acceptance for manual reconciliation: %j", (config) => {
    const result = fixture(config).run(dispatch(coreNpm));
    expect(result.status, result.stderr).toBe(1);
    for (const text of [
      "acceptance unknown",
      "parent=100/2",
      "parent_workflow=openclaw-release-publish.yml",
      "parent_ref=refs/tags/release-publish/aaaaaaaaaaaa-100",
      `workflow=${coreNpm}, ref=main`,
      "Hold publication and manually reconcile",
      "do not blindly redispatch",
    ]) {
      expect(result.stderr).toContain(text);
      expect(result.summary).toContain(text);
    }
    expect(result.outputs).toBe("");
    expect(result.savedEnv).toBe("");
    expect(result.beforeVerification).toEqual([]);
    expect(result.calls.filter(isDispatch)).toHaveLength(1);
    expect(cancellations(result)).toEqual([]);
  });

  it("preserves earlier detached children when a later POST has unknown acceptance", () => {
    const result = fixture({
      dispatchFailAt: 2,
      harness: `
${noops("verify_release_tag_target", "render_github_release_notes", "guard_existing_public_release")}
resolve_openclaw_npm_publish_state() { openclaw_npm_already_published=false; }
resolve_clawhub_release_plan() {
  clawhub_plan_path="$RUNNER_TEMP/plan.json"
  printf '%s' '{"normal":{"shouldDispatch":true,"ref":"main","workflow":"plugin-clawhub-release.yml"},"bootstrap":{"shouldDispatch":true,"ref":"main","workflow":"plugin-clawhub-new.yml"}}' > "$clawhub_plan_path"
}
verify_bootstrap_workflow_sha() { echo "$PARENT_WORKFLOW_SHA"; }
append_clawhub_dispatch_args() { clawhub_dispatch_args=(); }
`,
    }).run(step("Dispatch publish workflows").run!, {
      PUBLISH_OPENCLAW_NPM: "false",
      CLAWHUB_ONLY: "true",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.outputs).toBe("plugin_clawhub_run_id=92\n");
    expect(result.savedEnv).toBe("RELEASE_CLAWHUB_RUN_ID=92\n");
    expect(result.summary).toContain(url(92));
    expect(result.summary).toContain(`acceptance unknown (POST failed): parent=100/2`);
    expect(result.calls.filter(isDispatch)).toHaveLength(2);
  });
});

describe("optional Gateway publication notification", () => {
  const notificationName = "Notify Windows of published Gateway packages";
  const publisher = job("publish_openclaw_npm", "success");

  it("preserves publisher start and background completion after notification failure", () => {
    const jobs = [publisher, job(notificationName, "failure")];
    const states: RunState[] = [{ status: "in_progress", jobs }, terminal("success", ...jobs)];
    const started = childFixture({ 91: states }).run(
      source +
        'wait_for_run openclaw-npm-release.yml 91 "$PARENT_WORKFLOW_SHA" publish_openclaw_npm false',
    );
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout).toContain("publish_openclaw_npm started");
    const completed = childFixture({ 91: states }).run(
      source +
        'wait_for_run_background openclaw-npm-release.yml 91 "$PARENT_WORKFLOW_SHA" "$RUNNER_TEMP/result" false; wait "$wait_run_pid"; cat "$RUNNER_TEMP/result"',
    );
    expect(completed.status, completed.stderr).toBe(0);
    expect(completed.stdout.trim().endsWith("success")).toBe(true);
    expect(completed.summary).toContain("openclaw-npm-release.yml: success");
    expect(completed.calls.some(isCancel)).toBe(false);
  });

  it.each([
    { workflow: coreNpm, failed: "publish_openclaw_npm", conclusion: "failure" },
    { workflow: "plugin-npm-release.yml", failed: notificationName, conclusion: "failure" },
    { workflow: coreNpm, failed: notificationName, conclusion: "action_required" },
  ])(
    "still rejects $workflow / $failed / $conclusion",
    ({ workflow: workflowName, failed, conclusion }) => {
      const result = childFixture({
        91: [
          {
            status: "in_progress",
            jobs: [job(notificationName, "failure"), job(failed, conclusion)],
          },
        ],
      }).run(source + `wait_for_run ${workflowName} 91 "$PARENT_WORKFLOW_SHA" "" false`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("has failed jobs");
    },
  );

  it("does not accept a cancelled overall npm run", () => {
    const result = childFixture({
      91: [terminal("cancelled", publisher, job(notificationName, "cancelled"))],
    }).run(source + 'wait_for_run openclaw-npm-release.yml 91 "$PARENT_WORKFLOW_SHA" "" false');
    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toContain("openclaw-npm-release.yml: cancelled");
  });
});

describe("plugin npm child lifecycle", () => {
  it("waits for a failed child to finish without replacing it", () => {
    const states = failedBeforePublish;
    const result = childFixture({ 91: states, 92: succeeded }).run(
      step("Start core npm publication").run!,
    );
    expect(result).toMatchObject({ status: 1, dispatches: [], outputs: "" });
    expect(result.stderr).toContain("Plugin npm publish failed");
    expect(result.events).toEqual(states.map(({ status }) => `observed 91 ${status}`));
    expect(result.stderr).toContain("detached ClawHub publication is unaffected");
  });

  it.each([
    { count: 2, message: "gh: Server Error (HTTP 502)", calls: 3, succeeds: true },
    { count: 4, message: "gh: Server Error (HTTP 502)", calls: 4, succeeds: false },
    { count: 4, message: "gh: Not Found (HTTP 404)", calls: 1, succeeds: false },
  ])("bounds retries for $message ($count failures)", ({ count, message, calls, succeeds }) => {
    const result = childFixture({ 91: [succeeded[1]!] }, { count, message }).run(
      source + 'wait_for_run plugin-npm-release.yml 91 "$PARENT_WORKFLOW_SHA" "" false',
    );
    expect(result.status, result.stderr).toBe(succeeds ? 0 : 7);
    expect(result.events.filter((event) => event.startsWith("read "))).toHaveLength(calls);
    if (succeeds) {
      expect(result.summary).toContain("plugin-npm-release.yml: success");
    } else {
      expect(result.stderr).toContain(message);
    }
  });
});

it("drains failed ClawHub authorization through recovery sealing before the parent exits", () => {
  const approval = (conclusion: string | null, status = "completed") =>
    job("approve_plugins_clawhub_release", conclusion, status);
  const recovery = (conclusion: string | null, status = "completed") =>
    job("Seal exact ClawHub recovery manifest", conclusion, status);
  const states: RunState[] = [
    {
      status: "in_progress",
      jobs: [approval(null, "in_progress"), recovery(null, "queued")],
    },
    {
      status: "in_progress",
      jobs: [approval("failure"), recovery(null, "in_progress")],
    },
    terminal("failure", approval("failure"), recovery("success")),
  ];
  const result = fixture({
    runs: { 91: states },
    sleepSeconds: 0,
    harness: noops("verify_release_tag_target", "resolve_clawhub_release_plan"),
  }).run(step("Complete ClawHub publish workflows").run!, {
    CHILD_PLUGIN_CLAWHUB_RUN_ID: "91",
    CHILD_PLUGIN_CLAWHUB_BOOTSTRAP_RUN_ID: "",
    CHILD_BOOTSTRAP_WORKFLOW_SHA: "",
    CLAWHUB_AUTHORIZATION_OUTCOME: "failure",
    CLAWHUB_RECEIPT_OUTCOME: "skipped",
  });
  expect(result.status, result.stderr).toBe(1);
  expect(result.events).toEqual(states.map(({ status }) => `observed 91 ${status}`));
  expect(result.summary).toContain("plugin-clawhub-release.yml: failure");
  expect(result.stderr).toContain("collecting children without approving publication");
  expect(result.calls.some((call) => call.args.includes("POST") || isCancel(call))).toBe(false);
  expect(
    result.calls.some((call) => call.args.some((arg) => arg.endsWith("/pending_deployments"))),
  ).toBe(false);
});

it.each([coreNpm, bootstrap])("keeps a stale %s child from blocking core dispatch", (name) => {
  const result = fixture({
    children: [child(childWorkflow(name))],
    rejectFails: true,
    cancelStates: ["waiting"],
    harness: `
${noops("verify_release_tag_target", "render_github_release_notes", "guard_existing_public_release")}
resolve_openclaw_npm_publish_state() { openclaw_npm_already_published=false; }
resolve_clawhub_release_plan() {
  clawhub_plan_path="$RUNNER_TEMP/plan.json"
  printf '%s' '{"normal":{"shouldDispatch":true,"ref":"main","workflow":"plugin-clawhub-release.yml"},"bootstrap":{"shouldDispatch":true,"ref":"main","workflow":"plugin-clawhub-new.yml"}}' > "$clawhub_plan_path"
}
verify_bootstrap_workflow_sha() { echo "$PARENT_WORKFLOW_SHA"; }
append_clawhub_dispatch_args() { clawhub_dispatch_args=(); }
`,
  }).run(step("Dispatch publish workflows").run!, {
    PUBLISH_OPENCLAW_NPM: "true",
    RELEASE_CHILD_SWEEP_TIMEOUT_SECONDS: "0",
  });
  expect(result.status, result.stderr).toBe(0);
  if (name === coreNpm) {
    expect(result.stderr).toContain("needs a reviewer:");
    expect(result.summary).toContain("cancellation unconfirmed");
    expect(cancellations(result)).toEqual(["91"]);
  } else {
    expect(cancellations(result)).toEqual([]);
    expect(result.calls.some((call) => call.args.includes("plugin-clawhub-new.yml"))).toBe(false);
  }
  const firstDispatch = result.calls.findIndex(isDispatch);
  expect(firstDispatch).toBeGreaterThan(result.calls.findIndex(isCancel));
  expect(
    result.calls.slice(firstDispatch).some((call) => call.args[1] === "list" || isCancel(call)),
  ).toBe(false);
});

it.each([
  { name: clawhub, parent: "80/1", rejectFails: false },
  { name: clawhub, parent: "100/1", rejectFails: true },
  { name: coreNpm, parent: "80/1", rejectFails: false },
  { name: bootstrap, parent: "80/1", rejectFails: false },
])(
  "reclaims terminal $name children from $parent (rejectFails=$rejectFails)",
  ({ name, parent, rejectFails }) => {
    const result = fixture({
      children: [
        child({ ...childWorkflow(name, parent), head_branch: "release-publish/bbbbbbbbbbbb-123" }),
      ],
      rejectFails,
    }).run(dispatch(name));
    expect(result.status, result.stderr).toBe(0);
    if (rejectFails) {
      expect(result.stderr).toContain("::warning::");
    }
    expect(result.summary).toContain(`Reclaimed superseded ${name} child: ${url(91)}`);
    if (name === clawhub || name === bootstrap) {
      expect(result.savedEnv).toContain("=92");
    }
    expect(result.calls.filter(isCancel)).toHaveLength(1);
    const mutations = result.calls.filter((call) => call.args.includes("POST") || isCancel(call));
    expect(mutations.map((call) => call.args)).toEqual([
      expect.arrayContaining([
        "POST",
        `repos/${repo}/actions/runs/91/pending_deployments`,
        "state=rejected",
        "environment_ids[]=7",
      ]),
      expect.arrayContaining(["run", "cancel", "91"]),
      expect.arrayContaining(["POST", `repos/${repo}/actions/workflows/${name}/dispatches`]),
    ]);
  },
);

it.each<[string, Record<string, unknown>, Record<string, unknown>?]>([
  ["live publisher", { jobs: [{ status: "in_progress" }] }],
  ["this parent attempt", childWorkflow(clawhub, "100/2")],
  ["another actor", { actor: { login: "someone" } }],
  ["successful parent", {}, { conclusion: "success" }],
  ["live parent", {}, { status: "in_progress", conclusion: null }],
])("preserves children without cancellation authority: %s", (_, overrides, parent) => {
  const result = fixture({ children: [child(overrides)], parent }).run(dispatch());
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("ClawHub dispatch blocked by waiting run");
  expect(result.calls.filter((call) => isCancel(call) || isDispatch(call))).toEqual([]);
});

it.each([
  [clawhub, true, `${clawhub} [${tag}] publish parent=80/1`],
  [coreNpm, false, "OpenClaw NPM Release"],
] as const)(
  "ignores completed or uncorrelated %s children",
  (name, completedBeforeSweep, title) => {
    const result = fixture({
      children: [child({ ...childWorkflow(name), display_title: title })],
      completedBeforeSweep,
    }).run(dispatch(name));
    expect(result.status, result.stderr).toBe(0);
    expect(cancellations(result)).toEqual([]);
    expect(result.calls.some(isDispatch)).toBe(true);
  },
);

it.each(["none", "core", "clawhub", "untrusted-clawhub"])(
  "reclaims only older unowned plugin npm children (live parent=%s)",
  (otherParent) => {
    const npm = {
      path: ".github/workflows/plugin-npm-release.yml",
      display_title: `Plugin NPM Release [all-publishable] ${target}`,
    };
    const children = [
      child(npm),
      child({ ...npm, id: 93, created_at: "2026-09-24T02:00:00Z" }),
      child({ ...npm, id: 94 }),
    ];
    if (otherParent !== "none") {
      children.push(
        child({
          ...childWorkflow("openclaw-release-publish.yml"),
          id: 80,
          display_title: otherParent.includes("clawhub")
            ? `ClawHub registry update [${tag}]`
            : "OpenClaw Release Publish",
          head_branch:
            otherParent === "untrusted-clawhub" ? "main" : "release-publish/aaaaaaaaaaaa-80",
          status: "in_progress",
        }),
      );
    }
    const result = fixture({ children }).run(dispatch("plugin-npm-release.yml"), {
      CHILD_PLUGIN_NPM_RUN_ID: "94",
    });
    expect(result.status, result.stderr).toBe(0);
    const ownsNpm = otherParent === "core" || otherParent === "untrusted-clawhub";
    expect(cancellations(result)).toEqual(ownsNpm ? [] : ["91"]);
    if (ownsNpm) {
      expect(result.stderr).toContain("Another publish parent is live");
      expect(result.calls.some(isDispatch)).toBe(true);
    } else {
      expect(
        result.calls.filter((call) => call.args.includes(`repos/${repo}/actions/runs/100`)),
      ).toHaveLength(1);
    }
  },
);

const slotFixture = (name: string, title: string, status = "waiting"): Fixture => ({
  children: [child({ ...childWorkflow(name), display_title: title, status })],
});
it.each<[string, Fixture, boolean]>([
  ["failed cancellation", { children: [child()], rejectFails: true, cancelFails: true }, false],
  ["other release", slotFixture(clawhub, `${clawhub} [v2026.9.4] publish parent=80/1`), true],
  [
    "validation run",
    slotFixture(clawhub, `${clawhub} [${tag}] validation parent=80/1`, "in_progress"),
    true,
  ],
  ["legacy bootstrap", slotFixture(bootstrap, "Plugin ClawHub New"), true],
])("checks same-ref ClawHub slot ownership: %s", (_name, config, available) => {
  const name = config.children?.[0]?.path.endsWith(`/${bootstrap}`) ? bootstrap : clawhub;
  const result = fixture(config).run(dispatch(name), { RELEASE_CHILD_SWEEP_TIMEOUT_SECONDS: "0" });
  expect(result.status === 0, result.stderr).toBe(available);
  expect(result.calls.some(isDispatch)).toBe(available);
  if (!config.cancelFails) {
    expect(cancellations(result)).toEqual([]);
  }
});

it("cleans up recorded ClawHub children after a later dispatch fails", () => {
  const f = fixture({
    children: [child({ display_title: `${clawhub} [v2026.9.4] publish parent=80/1` })],
  });
  const dispatched = f.run(`${dispatch()}\nexit 1`);
  expect(dispatched.status).toBe(1);
  expect(dispatched.savedEnv).toContain("=92");
  const cleanup = f.run(`${source}source "$GITHUB_ENV"\ncleanup_clawhub_children`);
  expect(cleanup.status, cleanup.stderr).toBe(0);
  expect(cancellations(cleanup)).toContain("92");
  const rejection = cleanup.calls.findIndex((call) => call.args.includes("state=rejected"));
  expect([rejection >= 0, rejection < cleanup.calls.findIndex(isCancel)]).toEqual([true, true]);
});

it("cleans up the current parent's unfinished sealed recovery child", () => {
  const recovery = "plugin-clawhub-recovery.yml";
  const result = fixture({
    children: [child({ id: 94, ...childWorkflow(recovery) })],
  }).run(`${source}cleanup_clawhub_children`, { CHILD_CLAWHUB_RECOVERY_RUN_ID: "94" });
  expect(result.status, result.stderr).toBe(0);
  expect(cancellations(result)).toEqual(["94"]);
});

it.each<{ config: Fixture; env: NodeJS.ProcessEnv; messages: string[] }>([
  { config: { capped: true }, env: {}, messages: [] },
  {
    config: { children: [child(), child({ id: 93 })], cancelStates: ["waiting", "completed"] },
    env: { RELEASE_CHILD_SWEEP_TIMEOUT_SECONDS: "5" },
    messages: [url(93), "environment_ids[]=<id>", `gh run cancel --repo ${repo} 93`],
  },
])(
  "refuses dispatch when inventory or cancellation cannot establish a free slot: $config",
  ({ config, env, messages }) => {
    const result = fixture(config).run(dispatch(), env);
    expect(result.status, result.stderr).toBe(1);
    for (const message of messages) {
      expect(result.stderr).toContain(message);
    }
    expect(result.calls.some(isDispatch)).toBe(false);
  },
);

it.each(["in_progress", "completed"])(
  "failure cleanup cancels a waiting npm child and preserves a %s one",
  (status) => {
    const result = fixture({
      children: [child(), child({ id: 93, status, jobs: [{ status }] })],
    }).run(
      `${source}cleanup_clawhub_children() { :; }\n${step("Clean up npm children after failure").run}`,
      { CHILD_PLUGIN_NPM_RUN_ID: "91", CHILD_OPENCLAW_NPM_RUN_ID: "93" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(cancellations(result)).toEqual(["91"]);
    expect(result.calls.some((call) => call.args.includes("state=rejected"))).toBe(false);
  },
);

const visible = { versions: { "2026.9.6": {} }, "dist-tags": { latest: "2026.9.6" } };
const ledgerRunUrl = "https://github.com/openclaw/releases/actions/runs/92";
it.each<[string, Fixture, number]>([
  ["failed dispatch", { dispatchFails: true }, 1],
  ["failed sync", { ledger: ledgerStates("failure") }, 2],
])("leaves verification authoritative after %s", (_, config, calls) => {
  const result = fixture(config).run(`${source}sync_npm_beta_floor`, {
    RELEASE_LEDGER_TOKEN: "fixture-ledger",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("::warning::");
  expect(result.summary).toContain(
    "gh workflow run openclaw-npm-dist-tags.yml --repo openclaw/releases --ref main -f mode=sync_beta_to_stable before verification",
  );
  expect(result.calls).toHaveLength(calls);
});

it("does not sync non-latest channels", () => {
  const result = fixture().run(`${source}sync_npm_beta_floor`, {
    RELEASE_NPM_DIST_TAG: "beta",
    RELEASE_LEDGER_TOKEN: "fixture-ledger",
  });
  expect(result).toMatchObject({ status: 0, calls: [], summary: "" });
});

it.each([
  { error: 404, reads: 4 },
  { error: 403, reads: 1 },
])("stops publication when an accepted sync stays unreadable (HTTP $error)", ({ error, reads }) => {
  const result = fixture({ ledger: [error], dispatchResponse: { workflow_run_id: 92 } }).run(
    `${source}sync_npm_beta_floor`,
    { RELEASE_LEDGER_TOKEN: "fixture-ledger" },
  );
  expect(result.status).toBe(1);
  expect(result.calls.filter(isDispatch)).toHaveLength(1);
  expect(
    result.calls.filter((call) => call.args.includes("repos/openclaw/releases/actions/runs/92")),
  ).toHaveLength(reads);
  expect(result.summary).toContain(ledgerRunUrl);
});

it.each([
  { resume: false, visible: true, sync: "absent" },
  { resume: true, visible: true, sync: "absent" },
  { resume: false, visible: true, sync: "absent", tarballMissing: true },
  { resume: false, visible: false, sync: "absent" },
  { resume: false, visible: true, sync: "late" },
  { resume: true, visible: true, sync: "timeout" },
  { resume: false, visible: false, sync: "absent", childFailed: true },
])(
  "gates verification on child completion, registry visibility and own sync ($resume, $visible, $sync, $childFailed, $tarballMissing)",
  ({ resume, visible: isVisible, sync, childFailed, tarballMissing }) => {
    const transientRegistry = isVisible && !resume && sync === "absent" && !tarballMissing;
    const harness = `
${noops("resolve_clawhub_release_plan", "verify_release_tag_target", "record_postpublish_diagnostics", "upload_dependency_evidence_release_asset", "upload_release_evidence_assets", "append_release_proof_to_github_release")}
verify_published_release() {
  echo VERIFIED >> "$GITHUB_STEP_SUMMARY"
}
`;
    const result = fixture({
      runs: {
        "93": [
          { status: "in_progress", jobs: [job("publish_openclaw_npm", null, "in_progress")] },
          childFailed
            ? terminal("failure", job("publish_openclaw_npm", "failure"))
            : terminal("success", job("publish_openclaw_npm", "success")),
        ],
      },
      tarball: tarballMissing ? [404] : transientRegistry ? [404, 206] : [200],
      registry: transientRegistry
        ? [null, {}, { versions: { "2026.9.6": {} } }, visible]
        : [isVisible ? visible : { ...visible, "dist-tags": { latest: "2026.9.5" } }],
      harness,
      sleepSeconds: 300,
      ledger:
        sync === "timeout"
          ? ledgerStates("in_progress")
          : [
              404,
              502,
              ...ledgerStates("queued", "in_progress", "in_progress", "in_progress", "success"),
            ],
    }).run(step("Complete publish workflows").run!, {
      DEFER_CLAWHUB: String(resume),
      CHILD_PLUGIN_NPM_RUN_ID: "90",
      CHILD_PLUGIN_CLAWHUB_RUN_ID: "",
      CHILD_PLUGIN_CLAWHUB_BOOTSTRAP_RUN_ID: "",
      CHILD_BOOTSTRAP_WORKFLOW_SHA: "",
      CHILD_OPENCLAW_NPM_ALREADY_PUBLISHED: String(resume),
      CHILD_OPENCLAW_NPM_EXPECTED_WORKFLOW_REF: "main",
      CHILD_OPENCLAW_NPM_EXPECTED_WORKFLOW_SHA: sha,
      CHILD_OPENCLAW_NPM_RUN_ATTEMPT: "1",
      CHILD_OPENCLAW_NPM_RUN_ID: resume ? "" : "93",
      CORE_START_OUTCOME: "success",
      CLAWHUB_AUTHORIZATION_OUTCOME: "skipped",
      CLAWHUB_RECEIPT_OUTCOME: "skipped",
      RELEASE_NPM_VISIBILITY_TIMEOUT_SECONDS: transientRegistry ? "1800" : "0",
      ...(sync !== "absent" ? { RELEASE_LEDGER_TOKEN: "fixture-ledger" } : {}),
      ...(sync === "timeout" ? { RELEASE_NPM_DIST_TAG_SYNC_TIMEOUT_SECONDS: "900" } : {}),
    });
    expect(result.status, result.stderr).toBe(
      isVisible && !tarballMissing && sync !== "timeout" ? 0 : 1,
    );
    const registryReads = result.calls.filter((call) => call.binary === "curl");
    if (childFailed) {
      expect(result.outputs).not.toContain("accepted_core_npm_run_id=");
      expect(registryReads).toHaveLength(0);
      expect(result.summary).not.toContain("VERIFIED");
      return;
    }
    if (!resume) {
      expect(result.outputs).toContain("accepted_core_npm_run_id=93\n");
    }
    expect(registryReads).toHaveLength(transientRegistry ? 7 : isVisible ? 2 : 1);
    expect(
      registryReads.filter((call) =>
        call.args.includes("https://registry.npmjs.org/openclaw/-/openclaw-2026.9.6.tgz"),
      ),
    ).toHaveLength(transientRegistry ? 2 : isVisible ? 1 : 0);
    if (tarballMissing) {
      expect(result.stderr).toContain("tarball HTTP 404");
      expect(result.summary).not.toMatch(/VERIFIED|npm beta floor/);
      return;
    }
    expect(registryReads[0]?.args).toContain("Cache-Control: no-cache");
    if (sync === "timeout") {
      expect(result.stderr).toContain(
        `parent's own sync run is still in progress (${ledgerRunUrl})`,
      );
      expect(result.summary).toContain("verification was not judged against it");
      expect(result.summary).not.toContain("VERIFIED");
    } else if (isVisible) {
      expect(result.summary).toMatch(/npm registry:[\s\S]*npm beta floor:[\s\S]*VERIFIED/);
      if (sync === "late") {
        expect(result.stderr).toContain("status=in_progress elapsed=900s");
        expect(result.stderr).toContain("status=completed elapsed=1200s");
        expect(result.summary).toContain("npm beta floor: synced");
        const ledgerCalls = result.calls.filter((call) =>
          call.args.some((arg) => arg.startsWith("repos/openclaw/releases/")),
        );
        expect(ledgerCalls.every((call) => call.ledgerToken)).toBe(true);
        expect(ledgerCalls.filter(isDispatch)).toHaveLength(1);
        expect(JSON.parse(ledgerCalls[0]!.body!)).toEqual({
          ref: "main",
          inputs: { mode: "sync_beta_to_stable" },
        });
      }
    } else {
      expect(result.stderr).toContain("2026.9.5");
      expect(result.summary).not.toMatch(/VERIFIED|npm beta floor/);
    }
  },
);

describe("core roster readback loader", () => {
  it("loads the TypeScript plugin roster with the core-start Node flags", () => {
    const run = step("Start core npm publication").run!;
    const lines = run.split("\n");
    const importIndex = lines.findIndex((line) =>
      line.includes("./.release-harness/scripts/plugin-npm-prepared-release.mjs"),
    );
    const invocation = lines[importIndex - 1]!.trim();
    expect(invocation).toMatch(/^node .*<<'NODE'$/u);
    const flags = invocation
      .replace(/^node /u, "")
      .replace(/<<'NODE'$/u, "")
      .trim()
      .split(/\s+/u);
    const { NODE_OPTIONS: _nodeOptions, ...env } = process.env;
    const result = spawnSync(resolveTestNodeExecPath(), flags, {
      encoding: "utf8",
      env,
      input: 'await import("./scripts/plugin-npm-publication-readback.mjs");\n',
    });
    expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
    expect(result.status, result.stderr).toBe(0);
  });
});
