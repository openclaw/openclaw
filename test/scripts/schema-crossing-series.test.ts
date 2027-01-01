import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { commit, initGit, write } from "./mobile-release-git.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();
const node = requireNodeTool("node");
const series = path.resolve("scripts/perf/schema-crossing-series.mjs");

function seedRows(root: string, ...agents: string[]) {
  const sql = String.raw`import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const root = process.argv[1];
for (const agent of process.argv.slice(2)) {
  const dir = path.join(root, "state","agents",agent,"agent");
  fs.mkdirSync(dir,{recursive:true});
  const db = new DatabaseSync(path.join(dir,"openclaw-agent.sqlite"));
  db.exec("PRAGMA user_version=42; CREATE TABLE session_nodes(session_key, idx INTEGER, entry_json, n REAL); CREATE TABLE session_windows(session_id); CREATE TABLE transcript_events(session_id, seq, event_zstd BLOB, n REAL)");
  db.prepare("INSERT INTO session_nodes VALUES (?, ?, ?, ?)").run("b",9223372036854775807n,'☃🍵\x7f\x01\n"',1);
  db.exec("INSERT INTO session_nodes VALUES ('a',-9223372036854775808,NULL,1e-5); INSERT INTO transcript_events VALUES ('last',1,NULL,0.0001),('first',2,x'',-2.345),('first',1,x'ff00',1e16)");
  if(agent!=="main"){
    db.exec("CREATE TABLE synthetic_payload(payload BLOB)");
    const insert=db.prepare("INSERT INTO synthetic_payload VALUES (?)");
    insert.run(Buffer.from(Array.from({length:65},(_,i)=>i)));
    for(let i=0;i<128;i++)insert.run(Buffer.alloc(1));
  }
  if (agent === "synthetic-0") db.exec("PRAGMA user_version=41");
  db.close();
}`;
  execFileSync(node, ["--input-type=module", "-e", sql, root, ...agents]);
}

it("matches the original row digests for Unicode, blobs, nulls, reals and 64-bit integers", () => {
  const root = createTempDir("schema-digest-");
  seedRows(root, "synthetic-2", "synthetic-10", "main");
  const output = execFileSync(
    node,
    [
      "--input-type=module",
      "-e",
      'import {readSchemaCrossingOutcomes} from "./scripts/perf/schema-crossing-series.mjs"; console.log(JSON.stringify(readSchemaCrossingOutcomes(process.argv[1])))',
      root,
    ],
    { encoding: "utf8" },
  );
  const counts = { session_nodes: 2, session_windows: 0, transcript_events: 3 };
  expect(JSON.parse(output)).toEqual([
    {
      agent: "main",
      schema: 42,
      counts,
      contentSha256: "a1c33794f1e05f1af484be63677b22b61e86f6ec01c70dcb62555b6c18be74bd",
    },
    ...["synthetic-10", "synthetic-2"].map((agent) => ({
      agent,
      schema: 42,
      counts,
      contentSha256: "8690d3b6e862ed462f865a31113a8cf64b3a5b5eac3f7e0c7f70abc0802aa280",
    })),
  ]);
});

it("documents the six required paths and the optional compaction image", () => {
  const help = execFileSync(node, [series, "--help"], { encoding: "utf8" });
  for (const flag of [
    "baseline",
    "candidate",
    "node",
    "seed",
    "staging",
    "output",
    "compact-image",
  ]) {
    expect(help).toContain("--" + flag + " PATH");
  }
  const missing = spawnSync(node, [series], { encoding: "utf8" });
  expect(missing.status).toBe(1);
  expect(missing.stderr.trim().split("\n").at(-1)).toBe("[schema-crossing-series] FAILED (exit 1)");
});

const measure = String.raw`import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
const [, , mode, root, setting] = process.argv;
assert.equal(mode, "run");
assert.equal(setting, "allocation");
const temp=process.env.SCHEMA_CROSSING_TEMP_ROOT;
const stage=path.basename(temp);
const fixture=JSON.parse(fs.readFileSync(path.join(root,"fixture.json"),"utf8"));
assert.equal(path.basename(process.cwd()),stage.startsWith("A")?"old tree":"new tree");
const db = new DatabaseSync(path.join(root,"state","agents","synthetic-0","agent","openclaw-agent.sqlite"));
db.exec("PRAGMA user_version=42; UPDATE session_nodes SET idx=idx+1 WHERE idx <0");
if(process.env.DIFFERENT_ARM===stage) db.exec("DELETE FROM transcript_events");
db.close();
fs.mkdirSync(path.join(temp,"recovery"));
const receipt = Buffer.from(JSON.stringify({
  note:"fixture-note",
  stateDir:path.join(root,process.env.BAD_STATE===stage?"wrong":"state"),
  configPath:path.join(root,"state","openclaw.json"),
  status:process.env.BAD_RECEIPT===stage?"failed":"migrated",
  backup:{directory:path.join(temp,"recovery","native.databases"),databases:[{sizeBytes:21},{sizeBytes:9}]}
})+"\n");
if(process.env.BAD_UTF8===stage) receipt[receipt.indexOf("fixture-note")] = 255;
fs.writeFileSync(path.join(temp,"recovery","native.receipt.json"),receipt);
if(process.env.FAILED_ARM===stage) process.exit(9);
fs.writeFileSync(path.join(root,"summary.json"),JSON.stringify({fixture,mode:setting,elapsedMs:527.125}));`;

function fixture() {
  const root = fs.realpathSync(createTempDir("schema-series-"));
  const baseline = path.join(root, "old tree");
  const candidate = path.join(root, "new tree");
  const staging = path.join(root, "stage space");
  const seed = path.join(candidate, ".local", "seed");
  const output = path.join(candidate, ".local", "series output");
  const script = "scripts/perf/schema-crossing-measure.ts";
  const original = 'throw Error("must not overwrite")';
  for (const dir of [baseline, candidate]) {
    initGit(dir, { name: "Series Fixture", email: "fixture@example.invalid" });
    write(dir, "scripts/tsx.mjs", "");
    write(dir, script, dir === candidate ? measure : original);
    write(dir, "scripts/perf/schema-crossing-observer.ts", "");
    const observer = "scripts/perf/schema-crossing-child-observer.cjs";
    fs.copyFileSync(observer, path.join(dir, observer));
    commit(dir, "Fixture", "scripts");
  }
  fs.mkdirSync(staging);
  seedRows(seed, "synthetic-0");
  write(seed, "fixture.json", JSON.stringify({ agents: 1, sourceAgentSchema: 41, walBytes: 1024 }));
  const run = (status = 0, env: NodeJS.ProcessEnv = {}, disk?: { shim: string; image: string }) => {
    const paths = { baseline, candidate, node, seed, staging, output };
    const result = spawnSync(
      node,
      [
        ...(disk ? ["--import", pathToFileURL(disk.shim).href] : []),
        series,
        ...Object.entries(paths).flatMap(([key, file]) => ["--" + key, file]),
        ...(disk ? ["--compact-image", disk.image] : []),
      ],
      { encoding: "utf8", env: { ...process.env, ...env, GIT_NO_LAZY_FETCH: "1" } },
    );
    expect(result.status, result.stderr).toBe(status);
    if (env.SERIES_INTERRUPT_WRITE === "AA1.json.ready") {
      const runRoot = path.join(baseline, ".local", "lane2456", "qualifying-run");
      expect(fs.existsSync(path.join(runRoot, "summary.json"))).toBe(true);
      expect(fs.existsSync(path.join(staging, "AA1", "recovery", "native.receipt.json"))).toBe(
        true,
      );
      return result;
    }
    expect(fs.readdirSync(staging)).toEqual([]);
    expect(fs.readFileSync(path.join(baseline, script), "utf8")).toBe(original);
    for (const tree of [baseline, candidate]) {
      expect(fs.existsSync(path.join(tree, ".local", "lane2456", "qualifying-run"))).toBe(false);
      expect(fs.readdirSync(path.join(tree, "scripts")).toSorted()).toEqual(["perf", "tsx.mjs"]);
    }
    return result;
  };
  return { run, output, seed, root };
}

function mockDisk(root: string) {
  const disk = {
    shim: path.join(root, "disk.mjs"),
    image: path.join(root, "synthetic.sparseimage"),
  };
  fs.writeFileSync(disk.image, "fixture");
  fs.writeFileSync(
    disk.shim,
    String.raw`import fs from "node:fs";
fs.linkSync = () => { throw Object.assign(new Error("unsupported hard links"), { code: "ENOTSUP" }); };
if (process.env.SERIES_INTERRUPT_WRITE) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (!to.endsWith("/" + process.env.SERIES_INTERRUPT_WRITE)) return rename(from, to);
    JSON.parse(fs.readFileSync(from, "utf8"));
    throw new Error("interrupt publication");
  };
}
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const exec = child.execFileSync;
const arg = name => process.argv[process.argv.indexOf(name) + 1];
child.execFileSync = (bin, args, options) => {
  if (bin !== "/usr/bin/hdiutil") return exec(bin, args, options);
  if (args[0] === "info") {
    return Buffer.from(JSON.stringify({images:[{
      "image-path":arg("--compact-image"),
      "system-entities":[{"mount-point":arg("--staging")}]
    }]}));
  }
  if (args[0] === "detach") {
    if (fs.readdirSync(arg("--staging")).length) throw new Error("cleanup incomplete");
    throw new Error("fixture volume busy");
  }
  throw new Error("unexpected disk operation");
};
syncBuiltinESMExports();`,
  );

  return disk;
}

it.runIf(process.platform === "darwin")(
  "resumes on storage without hard links after a busy staging volume",
  () => {
    const { run, root, output } = fixture();
    const disk = mockDisk(root);
    expect(run(1, { SERIES_INTERRUPT_WRITE: "series.json" }, disk).stderr).toContain(
      "interrupt publication",
    );
    expect(fs.readdirSync(output)).toEqual([]);
    for (const label of ["AA1", "AA2"]) {
      const result = run(1, {}, disk);
      expect(result.stderr).toContain("fixture volume busy");
      expect(
        result.stdout
          .split("\n")
          .filter((line) => line.startsWith("PREPARE "))
          .map((line) => line.split(" ")[1]),
      ).toEqual([label]);
      expect(fs.readdirSync(output).filter((file) => file.endsWith(".partial"))).toEqual([]);
      for (const suffix of [".json", "-receipt.json"]) {
        expect(fs.existsSync(path.join(output, label + suffix))).toBe(true);
      }
    }
  },
  15000,
);

it.runIf(process.platform === "darwin")(
  "retains the measurement if the recovery record cannot be written",
  () => {
    const { run, root, output } = fixture();
    const first = run(1, { SERIES_INTERRUPT_WRITE: "AA1.json.ready" }, mockDisk(root));
    expect(first.stderr).toContain("Retaining unresolved arm AA1");
    expect(first.stderr).toContain("interrupt publication");
    expect(first.stderr).not.toContain("fixture volume busy");
    expect(
      fs
        .readdirSync(output)
        .filter((name) => name.startsWith("AA1") && /\.(json|partial|ready)$/u.test(name)),
    ).toEqual([]);
  },
);

it.runIf(process.platform === "darwin").each(["AA1-receipt.json", "AA1.json"])(
  "finishes publishing %s after a rename failure without measuring AA1 twice",
  (file) => {
    const { run, root, output } = fixture();
    const disk = mockDisk(root);
    const first = run(1, { SERIES_INTERRUPT_WRITE: file }, disk);
    expect(first.stderr).toContain("interrupt publication");
    expect(first.stderr).toContain("fixture volume busy");
    expect(first.stdout).toContain("START AA1");
    expect(fs.existsSync(path.join(output, file))).toBe(false);
    expect(fs.existsSync(path.join(output, "AA1.json"))).toBe(false);
    const interrupted = path.join(output, file + ".partial");
    fs.writeFileSync(interrupted, "incomplete", { flag: "wx" });
    const priorRecord = path.join(output, "AA2.json.ready.partial");
    fs.writeFileSync(priorRecord, "interrupted", { flag: "wx" });
    const next = run(1, { FAILED_ARM: "AA1" }, disk);
    expect(fs.readFileSync(priorRecord, "utf8")).toBe("interrupted");
    fs.unlinkSync(priorRecord);
    expect(fs.readFileSync(interrupted, "utf8")).toBe("incomplete");
    fs.unlinkSync(interrupted);
    expect(next.stderr).toContain("fixture volume busy");
    expect(next.stdout).not.toContain("PREPARE AA1");
    expect(next.stdout).toContain("START AA2");
    for (const suffix of [".json", "-receipt.json"]) {
      const saved = fs.readFileSync(path.join(output, "AA1" + suffix), "utf8");
      expect(JSON.parse(saved)).toBeTruthy();
    }
    expect(fs.readdirSync(output).filter((name) => /\.(ready|partial)$/u.test(name))).toEqual([]);
  },
  15000,
);

it.runIf(process.platform === "darwin")(
  "attempts compaction after cleanup and preserves the child failure",
  () => {
    const { run, root } = fixture();
    const result = run(1, { FAILED_ARM: "AA1" }, mockDisk(root));
    expect(result.stderr).toContain("fixture volume busy");
    expect(result.stderr).toContain("AA1 failed (9)");
  },
);

const labels = [
  "AA1",
  "AA2",
  "A1",
  "B1",
  "A2",
  "B2",
  "AA3",
  "AA4",
  "A3",
  "B3",
  "A4",
  "B4",
  "A5",
  "B5",
];
it.runIf(process.platform === "darwin")(
  "serializes all 14 arms and validates receipts on resume",
  () => {
    const { run, output, seed } = fixture();
    const { stdout } = run();
    expect(
      stdout
        .split("\n")
        .filter((line) => line.startsWith("DONE "))
        .map((line) => line.split(" ")[1]),
    ).toEqual(labels);
    for (const label of labels) {
      const prefix = path.join(output, label);
      const result = JSON.parse(fs.readFileSync(prefix + ".json", "utf8"));
      expect(result).toMatchObject({
        elapsedMs: 527.125,
        backupBytes: 30,
        receiptStatus: "migrated",
        outcomes: [{ agent: "synthetic-0", schema: 42 }],
      });
      expect(
        fs.readdirSync(prefix + "-profiles").some((file) => file.endsWith(".cpuprofile")),
      ).toBe(true);
      expect(
        fs
          .readdirSync(prefix + "-children")
          .some((file) =>
            fs
              .readFileSync(path.join(prefix + "-children", file), "utf8")
              .includes('"kind":"exit"'),
          ),
      ).toBe(true);
    }
    expect(run().stdout.trim()).toBe("COMPLETE");
    const first = path.join(output, "AA1-receipt.json");
    const expected = fs.readFileSync(first);
    fs.copyFileSync(path.join(output, "AA2-receipt.json"), first);
    expect(run(1).stderr).toContain("another backup root");
    fs.writeFileSync(first, expected);
    expect(run().stdout.trim()).toBe("COMPLETE");
    fs.unlinkSync(path.join(output, "A1-receipt.json"));
    expect(run(1).stderr).toContain("A1-receipt.json");
    write(
      seed,
      "fixture.json",
      JSON.stringify({ agents: 1, sourceAgentSchema: 41, walBytes: 2048 }),
    );
    expect(run(1).stderr).toContain("Proof inputs changed");
  },
  30000,
);

it.runIf(process.platform === "darwin").each([
  ["FAILED_ARM", "AA1"],
  ["DIFFERENT_ARM", "B1"],
  ["BAD_RECEIPT", "AA2"],
  ["BAD_STATE", "AA1"],
  ["BAD_UTF8", "AA1"],
])(
  "stops on %s without publishing a result or leaking a fixture",
  (flag, label) => {
    const { run, output } = fixture();
    run(1, { [flag]: label });
    expect(fs.existsSync(path.join(output, label + ".log"))).toBe(true);
    expect(fs.existsSync(path.join(output, label + ".json"))).toBe(false);
    expect(fs.existsSync(path.join(output, labels[labels.indexOf(label) + 1] + ".log"))).toBe(
      false,
    );
  },
  15000,
);
