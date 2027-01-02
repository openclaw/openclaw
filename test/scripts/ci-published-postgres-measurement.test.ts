import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { workloadSql } from "../../scripts/perf/postgres-recovery-series-sql.mjs";
import {
  admitBaseline,
  cells,
  metricKeys,
  reduceSeries,
} from "../../scripts/perf/postgres-recovery-series.mjs";
import { readWorkflow, requiredWorkflowStep } from "./ci-workflow.test-support.js";

const host = "scripts/e2e/lib/upgrade-survivor/postgres-cutover/measure.py";
function hostCheck(code: string) {
  const loader =
    "import importlib.util; spec=importlib.util.spec_from_file_location('native_measure'," +
    JSON.stringify(host) +
    "); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m); ";
  return spawnSync("python3", ["-IB", "-c", loader + code], { stdio: "pipe" }).status;
}
const sha = "c".repeat(40);
const digest = (i: number) => i.toString(16).padStart(64, "0");
const base = { run: "11", artifact: "12", package: digest(1), manifest: digest(2) };
const candidate = {
  source: sha,
  run: "13",
  artifact: "14",
  package: digest(3),
  manifest: digest(4),
  filename: "candidate.tgz",
};
const bindings = Object.fromEntries(
  ["A", "B"].map((arm, i) => [
    arm,
    {
      source: i ? sha : "a501f05e8c6c23ba203480d085673049c1fcdfe2",
      t: digest(i ? 3 : 1),
      next: digest(5 + i),
    },
  ]),
);
function samples() {
  return cells.map((id: string, i: number) => {
    const arm = id.slice(-1);
    const metrics = Object.fromEntries(metricKeys.map((k: string) => [k, 10 + i]));
    metrics["phase.full.calls"] = 4 * (10 + i);
    metrics["phase.full.rows"] = 4 * 4100;
    for (const phase of [
      "prepare",
      "betweenPrepareAndStop",
      "stopThroughReady",
      "afterReadyToExit",
    ]) {
      metrics["phase." + phase + ".rows"] = 4100;
    }
    return {
      id,
      arm,
      ...bindings[arm]!,
      runId: "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
      storeId: "00000000-0000-4000-8001-" + String(i).padStart(12, "0"),
      payload: digest(7),
      cache: digest(8),
      bare: "sha256:" + digest(9),
      pg: "sha256:" + digest(10),
      pgVersion: 170011,
      resources: { app: [4, 4294967296, 0], pg: [2, 2147483648, 0, 134217728] },
      checks: {
        historyAckReadBack: true,
        workspaceAckReadBack: true,
        activation: "committed",
        publication: arm === "A" ? "copied" : "reused",
        payloadRows: 4096,
        payloadBytes: 67117056,
      },
      cleanup: true,
      metrics,
    };
  });
}
describe("native successful PostgreSQL timing series", () => {
  it("only switches with an explicit sealed baseline and preserves the rollback job", () => {
    const wf = readWorkflow(".github/workflows/ci-published-driver-update.yml");
    const steps = wf.jobs["postgres-cutover"].steps;
    expect(requiredWorkflowStep(steps, "Measure successful PostgreSQL updates").if).toContain(
      "measurement_baseline",
    );
    expect(requiredWorkflowStep(steps, "Qualify installed reuse and recapture").if).toContain(
      "measurement_baseline == ''",
    );
    expect(wf.permissions).toEqual({ contents: "read", actions: "read" });
    expect(admitBaseline(JSON.stringify(base), candidate, sha)).toMatchObject(base);
  });
  it.each([
    "wrong-head",
    "same-archive",
    "missing-manifest",
    "bad-run",
    "extra-field",
    "wrong-file",
  ])("rejects substituted input: %s", (which) => {
    const a = { ...base },
      b = { ...candidate };
    if (which === "wrong-head") {
      b.source = "a".repeat(40);
    }
    if (which === "same-archive") {
      a.package = b.package;
    }
    if (which === "missing-manifest") {
      a.manifest = "";
    }
    if (which === "bad-run") {
      a.run = "1,2";
    }
    if (which === "extra-field") {
      Object.assign(a, { shell: "unused" });
    }
    if (which === "wrong-file") {
      b.filename = "x.tgz";
    }
    expect(() => admitBaseline(JSON.stringify(a), b, sha)).toThrow();
  });
  it("uses ten fixed cells and refuses time that cannot include remaining cells and cleanup", () => {
    expect(cells).toEqual(["1-A", "1-B", "2-A", "2-B", "3-A", "3-B", "4-A", "4-B", "5-A", "5-B"]);
    expect(hostCheck("m.admit_window(2100,10)")).toBe(1);
    expect(hostCheck("m.admit_window(4100,10)")).toBe(0);
  });
  it("retains raw pairs, nearest-rank p95, spread and investigations from zero", () => {
    const series = samples();
    series[0]!.metrics.stopToReadyMs = 0.1;
    series[0]!.metrics["phase.stopThroughReady.calls"] = 0;
    series[0]!.metrics["phase.full.calls"] = 30;
    const out = reduceSeries(series, bindings);
    expect(out.byArm.A.stopToReadyMs!.p95).toBe(18);
    expect(out.byArm.B.stopToReadyMs!.median).toBe(15);
    expect(out.byArm.A.stopToReadyMs!.spread).toBe(17.9);
    expect(out.pairs).toHaveLength(5);
    expect(out.investigate.length).toBeGreaterThan(0);
  });
  it.each([
    "missing-ack",
    "uncommitted",
    "sequence",
    "count",
    "arm-source",
    "successor",
    "metrics",
    "payload",
    "cache",
    "cores",
    "swap",
    "cleanup",
    "privacy",
    "store",
  ])("refuses unusable sample: %s", (which) => {
    const a = samples();
    if (which === "missing-ack") {
      a[0]!.checks.workspaceAckReadBack = false;
    }
    if (which === "uncommitted") {
      a[0]!.checks.activation = "pending";
    }
    if (which === "sequence") {
      a.reverse();
    }
    if (which === "count") {
      a.pop();
    }
    if (which === "arm-source") {
      a[1]!.source = a[0]!.source;
    }
    if (which === "successor") {
      a[1]!.next = a[0]!.next;
    }
    if (which === "metrics") {
      delete a[0]!.metrics.prepareMs;
    }
    if (which === "payload") {
      a[1]!.payload = digest(11);
    }
    if (which === "cache") {
      a[1]!.cache = digest(12);
    }
    if (which === "cores") {
      a[1]!.resources.app[0] = 8;
    }
    if (which === "swap") {
      a[1]!.resources.pg[2] = 1024;
    }
    if (which === "cleanup") {
      a[0]!.cleanup = false;
    }
    if (which === "privacy") {
      Object.assign(a[0]!, { stderr: "synthetic extra" });
    }
    if (which === "store") {
      a[1]!.storeId = a[0]!.storeId;
    }
    expect(() => reduceSeries(a, bindings)).toThrow();
  });
  it("uses the isolated socket and non-superuser application role", () => {
    const runner = readFileSync(host, "utf8");
    expect(runner).toContain("NOSUPERUSER NOCREATEDB NOCREATEROLE");
    expect(runner).toContain("shared_preload_libraries=pg_stat_statements");
    expect(runner).toContain("--network=none");
    expect(runner).toContain("memory.swap.max");
  });
});

const authInput = `
import json
s={'source':m.BASE,'run':'11','artifact':'12','package':'a'*64,'manifest':'b'*64}
bind={'repository':'openclaw/openclaw','source':m.BASE,'runId':'11','artifactId':'12','harnessSha':'d'*40,'jobId':'13','attempt':'1','artifactDigest':'sha256:'+'c'*64}
s['binding']=json.dumps(bind)
h='e'*40
a={'source':m.BASE,'repository':'openclaw/openclaw','harness':h,'producerRun':'11','artifactId':'12','producerHarness':bind['harnessSha'],'producerJob':'13','producerAttempt':'1','producerArtifactDigest':bind['artifactDigest'],'tSha256':s['package'],'manifestSha256':s['manifest'],'packageCommit':None,'buildId':'old'}
p={'artifactId':'12','producerRun':'11','builds':{'sourceCommit':m.BASE,'previous':{'commit':None,'buildId':'old','schema':42,'announcedSchema':42,'agentSchema':48},'next':{'commit':m.BASE,'buildId':'new','schema':43,'agentSchema':48}}}
`;
it.each([
  ["", 0],
  ["a['producerJob']='14'", 1],
  ["a['manifestSha256']='c'*64", 1],
  ["a['tSha256']='c'*64", 1],
  ["p['builds']['next']['commit']=h", 1],
  ["p['builds']['next']['agentSchema']=49", 1],
  ["p['builds']['next']['buildId']='old'", 1],
  ["p['builds']['previous']['announcedSchema']=43; p['builds']['next']['schema']=44", 0],
  ["p['builds']['previous']['announcedSchema']=43", 1],
  [
    "p['builds']['previous']['announcedSchema']=43; p['builds']['previous']['schema']=43; p['builds']['next']['schema']=44",
    1,
  ],
  ["p['builds']['next']['schema']=42", 1],
] as const)("independently verifies both-arm provenance: %s", (mutation, status) => {
  expect(hostCheck(authInput + "\n" + mutation + "\nm.verify_pair('A',s,a,p,h)")).toBe(status);
});

it("blocks duplicate producer input and rejects a missing/ambiguous statistics epoch", async () => {
  expect(() =>
    admitBaseline(JSON.stringify(base).replace("{", '{"run":"999",'), candidate, sha),
  ).toThrow();
  const sample = {
    before: { state: { namespace: "src" } },
    recovery: { namespace: "restore_01234567890123456789012345678901" },
    update: { runId: "test" },
    payloadBefore: { rows: 4096 },
  };
  await expect(
    workloadSql({ query: async () => ({ rows: [] }) }, sample, "A", "epoch"),
  ).rejects.toThrow();
});
it("classifies full-run scoped queries without exporting query text or treating missing evidence as zero", async () => {
  const src = "src",
    dst = "restore_01234567890123456789012345678901";
  const settings = {
    role: "measure",
    db: "measure",
    version: "17.11",
    extversion: "1.11",
    utility: "on",
    track: "top",
    capacity: "20000",
    dealloc: "0",
    epoch: "epoch",
  };
  const rows: Array<
    typeof settings & { queryid: string; query: string; calls: string; rows: string }
  > = [];
  const add = (query: string, delivered: number) =>
    rows.push({
      ...settings,
      query,
      queryid: String(rows.length + 1),
      calls: "1",
      rows: String(delivered),
    });
  for (const [table, names, keys, n] of [
    ["config_machine_state", ["state_key", "value_json", "updated_at_ms"], ["state_key"], 4100],
    [
      "agent_databases",
      ["agent_id", "path", "schema_version", "last_seen_at", "size_bytes"],
      ["agent_id", "path"],
      2,
    ],
    [
      "acp_replay_events",
      ["session_id", "seq", "at", "session_key", "run_id", "update_json", "estimated_bytes"],
      ["session_id", "seq"],
      0,
    ],
  ] as const) {
    const cols = names.map((k) => '"' + k + '"').join(","),
      order = keys.map((k) => '"' + k + '"').join(",");
    add(
      'INSERT INTO "' +
        dst +
        '"."' +
        table +
        '" (' +
        cols +
        ") SELECT " +
        cols +
        ' FROM "' +
        src +
        '"."' +
        table +
        '"',
      n,
    );
    for (const ns of [src, dst]) {
      add("SELECT " + cols + ' FROM "' + ns + '"."' + table + '" ORDER BY ' + order, n);
    }
  }
  add("SELECT 'synthetic-private-literal'", 1);
  const result = () =>
    workloadSql(
      { query: async () => ({ rows }) },
      {
        before: { state: { namespace: src } },
        recovery: { namespace: dst },
        payloadBefore: { rows: 4096 },
        update: { runId: "run" },
      },
      "A",
      "epoch",
    );
  const got = await result();
  expect(got["whole.select.calls"]).toBe(7);
  expect(got["copy.config_machine_state.rows"]).toBe(4100);
  expect(JSON.stringify(got)).not.toContain("synthetic-private");
  rows[0]!.dealloc = "1";
  await expect(result()).rejects.toThrow();
  rows[0]!.dealloc = "0";
  rows.splice(0, 1);
  await expect(result()).rejects.toThrow("missing/ambiguous local copy");
});
it("checks label ownership before removal and exports neither diagnostics nor results on cancellation", () => {
  expect(
    hostCheck(`
import tempfile,pathlib,json
with tempfile.TemporaryDirectory() as tmp:
 t=pathlib.Path(tmp); job=m.Series.__new__(m.Series); job.work=t/'private'; job.work.mkdir(); job.public=t/'public';job.public.mkdir()
 job.nonce='n';job.label='org.openclaw.cutover=n';job.stage='2-A';job.active=None;job.owned_tag=False;job.cleaned=['1-A','1-B'];job.log=(job.work/'secret').open('w');job.log.write('private synthetic');job.ids={'a'*64}
 ids=list(job.ids);removed=[]
 def token(*args):
  if args[0]=='ps': return ' '.join(x for x in ids if args[-1] in ['label='+job.label,'id='+x])
  return 'wrong' if not removed else job.nonce
 def docker(*args,**opts): ids.remove(args[-1])
 job.token=token;job.docker=docker
 try: job.delete_containers();raise AssertionError()
 except ValueError: pass
 assert ids
 removed.append(True);job.finish(143)
 assert not ids and not job.work.exists() and not (job.public/'series.json').exists()
 assert json.loads((job.public/'cleanup.json').read_text())=={'exitCode':143,'resourcesAbsent':True,'finishedCells':['1-A','1-B']}
 assert json.loads((job.public/'failure.json').read_text())=={'stage':'2-A','exitCode':143}
`),
  ).toBe(0);
});

it("verifies each produced regular archive, refusing a swapped arm or a linked successor", () => {
  expect(
    hostCheck(`
import hashlib,tempfile,pathlib,os
with tempfile.TemporaryDirectory() as tmp:
 root=pathlib.Path(tmp); seals={}
 for arm in ['A','B']:
  p=root/arm; p.mkdir(); seals[arm]={}
  for filename,k in [('t.tgz','tSha256'),('next.tgz','successorSha256')]:
   data=(arm+filename).encode();(p/filename).write_bytes(data);seals[arm][k]=hashlib.sha256(data).hexdigest()
  m.seal_archives(p,seals[arm])
 def rejected():
  try: m.seal_archives(root/'A',seals['A'])
  except (OSError,ValueError): return
  raise AssertionError()
 n=root/'A/next.tgz'; original=n.read_bytes(); n.write_bytes((root/'B/next.tgz').read_bytes()); rejected()
 n.unlink(); (root/'original').write_bytes(original); n.symlink_to(root/'original'); rejected()
`),
  ).toBe(0);
});

it("stops oversized structured output before its producer can finish", () => {
  expect(
    hostCheck(`
import os,pathlib,sys,tempfile,time
with tempfile.TemporaryDirectory() as tmp:
 root=pathlib.Path(tmp); job=m.Series.__new__(m.Series)
 job.work=root; job.limit=time.monotonic()+10; job.active=None; job.env={'PATH':os.defpath}; job.log=(root/'private.log').open('wb')
 child="import os,pathlib,sys; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); sys.stdout.buffer.write(b'x'*(4*1024*1024)); sys.stdout.buffer.flush(); pathlib.Path(sys.argv[2]).write_text('finished')"
 try:
  job.run(sys.executable,'-IB','-c',child,root/'pid',root/'finished',output=True,cap=5)
 except ValueError: pass
 else: raise AssertionError('oversized structured output was accepted')
 assert not (root/'finished').exists(), 'producer completed before the output limit was checked'
 assert job.active is None
 try: os.kill(int((root/'pid').read_text()),0)
 except ProcessLookupError: pass
 else: raise AssertionError('oversized producer is still running')
 job.log.close()
`),
  ).toBe(0);
});

it("bounds private diagnostics across commands while draining both output streams", () => {
  expect(
    hostCheck(`
import os,pathlib,sys,tempfile,time
with tempfile.TemporaryDirectory() as tmp:
 root=pathlib.Path(tmp); job=m.Series.__new__(m.Series)
 job.work=root; job.limit=time.monotonic()+20; job.active=None; job.env={'PATH':os.defpath}; job.log=(root/'private.log').open('wb')
 child="import sys; sys.stderr.buffer.write(b'e'*(12*1024*1024)); sys.stderr.buffer.flush(); sys.stdout.buffer.write(b'{}')"
 assert job.run(sys.executable,'-IB','-c',child,output=True,cap=5)==b'{}'
 job.run(sys.executable,'-IB','-c',"import sys; sys.stdout.buffer.write(b'o'*(12*1024*1024))",cap=5)
 job.log.flush()
 assert (root/'private.log').stat().st_size<=8*1024*1024, 'private diagnostics exceeded their retained byte budget'
 assert job.active is None
 job.log.close()
`),
  ).toBe(0);
});

it.each(["boundary", "exit", "deadline"])(
  "preserves structured-command completion requirements: %s",
  (mode) => {
    expect(
      hostCheck(`
import os,pathlib,sys,tempfile,time,subprocess
mode=${JSON.stringify(mode)}
with tempfile.TemporaryDirectory() as tmp:
 root=pathlib.Path(tmp); job=m.Series.__new__(m.Series)
 job.work=root; job.limit=time.monotonic()+10; job.active=None; job.env={'PATH':os.defpath}; job.log=(root/'private.log').open('wb')
 if mode=='boundary':
  assert job.run(sys.executable,'-IB','-c',"import sys; sys.stdout.buffer.write(b'x'*(1024*1024))",output=True,cap=5)==b'x'*(1024*1024)
 else:
  child="import os,pathlib,sys,time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); print('{}',flush=True); "+("sys.exit(7)" if mode=='exit' else "time.sleep(60)")
  try: job.run(sys.executable,'-IB','-c',child,root/'pid',output=True,cap=0.5 if mode=='deadline' else 5)
  except (ValueError,subprocess.TimeoutExpired): pass
  else: raise AssertionError('invalid command completion was accepted')
  try: os.kill(int((root/'pid').read_text()),0)
  except ProcessLookupError: pass
  else: raise AssertionError('failed command is still running')
 assert job.active is None
 job.log.close()
`),
    ).toBe(0);
  },
);

it("records the checked callee's producer Node declaration and rejects ambiguous setup", () => {
  expect(
    hostCheck(`
from pathlib import Path
import subprocess
raw=Path('.github/workflows/install-smoke-reusable.yml').read_bytes()
version=m.producer_node(raw)
assert version=='24.24.0'
bad=b"jobs: {installer_smoke_candidate_payload: {steps: []}}"
try: m.producer_node(bad)
except subprocess.CalledProcessError: pass
else: raise AssertionError()
`),
  ).toBe(0);
});
