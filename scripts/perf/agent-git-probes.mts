import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { installAgentGitShim } from "../../src/infra/agent-git-shim-install.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    "scratch-parent": { type: "string" },
    files: { type: "string" },
    commits: { type: "string" },
    samples: { type: "string" },
    "shared-shallow": { type: "boolean" },
    "history-blobs": { type: "boolean" },
    pickaxe: { type: "boolean" },
    "bounded-history": { type: "boolean" },
    "show-patch": { type: "boolean" },
    "history-repository": { type: "string" },
    "aa-only": { type: "boolean" },
    "ab-only": { type: "boolean" },
    "allocation-preload": { type: "string" },
    warm: { type: "boolean" },
    "baseline-shim": { type: "string" },
  },
});
if (!values["scratch-parent"]) {
  throw new Error("--scratch-parent is required; only the new child directory is removed");
}
const integer = (name: "files" | "commits" | "samples", fallback: number) =>
  parseStrictIntegerOption({ raw: values[name] ?? "", label: `--${name}`, fallback, min: 1 });
const files = integer("files", 62_000);
const commits = integer("commits", 20_000);
const samples = integer("samples", 5);
const sharedShallow = values["shared-shallow"] === true;
const boundedHistory = values["bounded-history"] === true;
const pickaxe = values.pickaxe === true || boundedHistory;
const showPatch = values["show-patch"] === true;
const historyBlobs = values["history-blobs"] === true || pickaxe || showPatch;
const historyRepository = values["history-repository"];
if (showPatch && (!historyRepository || !values.warm || pickaxe)) {
  throw new Error("--show-patch requires --history-repository and --warm and excludes --pickaxe");
}
if (historyRepository && !pickaxe && !showPatch) {
  throw new Error("--history-repository requires --pickaxe or --show-patch");
}
const baselineShimPath = values["baseline-shim"] ?? "";
if (sharedShallow && (!baselineShimPath || commits < 4010)) {
  throw new Error("--shared-shallow requires --baseline-shim and at least 4010 commits");
}
if (historyBlobs && (!baselineShimPath || sharedShallow)) {
  throw new Error("--history-blobs requires --baseline-shim and excludes --shared-shallow");
}
if (values["aa-only"] && values["ab-only"]) {
  throw new Error("--aa-only and --ab-only are mutually exclusive");
}
const root = mkdtempSync(path.join(values["scratch-parent"], "agent-git-probes-"));
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: os.platform() === "win32" ? "NUL" : "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "gc.auto",
  GIT_CONFIG_VALUE_0: "0",
  GIT_CONFIG_KEY_1: "maintenance.auto",
  GIT_CONFIG_VALUE_1: "false",
};
const git = (cwd: string, args: string[], input?: string) => {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    env,
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]}: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout.trim();
};
// Diff output can contain arbitrary bytes and can dwarf the driver's own memory.
async function measurePatch(args: string[], sampleEnv: NodeJS.ProcessEnv) {
  const digest = createHash("sha256");
  const child = spawn("/usr/bin/time", args, {
    cwd: workspace,
    env: sampleEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => digest.update(chunk));
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    // The timing summary is at the end of stderr.
    stderr = (stderr + chunk).slice(-65536);
  });
  await once(child, "close");
  return { status: child.exitCode, stderr, outputSha256: digest.digest("hex") };
}
type Sample = {
  lane: string;
  wallMs: number;
  cpuMs: number;
  maxRssBytes: number;
  packBytes: number;
  offeredObjects: number;
  fetchChildren: number;
  gitStarts: number;
  transports: number;
  shallowChanged: number;
  exitCode: number | null;
  hint: boolean;
  newPacks: number;
  newPromisorPacks: number;
  outputSha256: string;
  allocationCalls: number;
  allocationRequestedBytes: number;
  load: number[];
};
const rows: Sample[] = [];
const origin = historyRepository ? path.resolve(historyRepository) : path.join(root, "origin.git");
const template = path.join(root, "template");
const workspace = path.join(root, "workspace");
const bin = path.join(root, "bin");
const baselineBin = path.join(root, "baseline-bin");
const report = (message: string) => process.stderr.write(`${message}\n`);
try {
  report(
    historyRepository
      ? `Public-history fixture: ${historyRepository}; ${root}`
      : `Synthetic fixture: ${files} files, ${commits} history commits; ${root}`,
  );
  mkdirSync(bin);
  await installAgentGitShim(bin, env.PATH ?? "");
  if (sharedShallow || historyBlobs) {
    mkdirSync(baselineBin);
    writeFileSync(path.join(baselineBin, "git"), readFileSync(baselineShimPath), { mode: 0o755 });
  }
  const content = "synthetic workspace content\n".padEnd(18_000, "x");
  let history = "";
  if (!historyRepository) {
    git(root, ["init", "--bare", "--initial-branch=main", origin]);
    git(origin, ["config", "uploadpack.allowFilter", "true"]);
    git(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    let input = `blob\nmark :1\ndata ${Buffer.byteLength(content)}\n${content}\ncommit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\ndata 4\nbase\n`;
    for (let index = 0; index < files; index++) {
      input += `M 100644 :1 files/${Math.floor(index / 1000)}/file-${index}.txt\n`;
    }
    input += "\n";
    for (let index = 0; index < commits; index++) {
      history = boundedHistory
        ? `selectThemeSettings ${index}\n`.padEnd(4096, "x") + "\n"
        : historyBlobs
          ? `${history}history ${index}\n`
          : `history ${index}\n`;
      const text = history;
      input += `commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> ${1700000001 + index} +0000\ndata 7\nhistory\nM 100644 inline history.txt\ndata ${text.length}\n${text}\n`;
    }
    git(origin, ["fast-import", "--quiet"], input);
    git(origin, ["repack", "-adq"]);
  }
  git(root, [
    "clone",
    "--filter=blob:none",
    "--no-checkout",
    "--single-branch",
    "--upload-pack=git -c uploadpack.allowFilter=true upload-pack",
    ...(sharedShallow ? ["--depth=10"] : []),
    pathToFileURL(origin).href,
    template,
  ]);
  const base = git(template, ["rev-parse", "HEAD"]);
  if (showPatch) {
    // Warm the exact patch once. Walking the trees would also fetch unchanged files.
    const warm = spawnSync("git", ["-C", template, "show", "-U1", base], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
    });
    if (warm.status !== 0) {
      throw new Error(`git show: ${warm.error?.message ?? warm.stderr}`);
    }
  }
  if (historyRepository) {
    mkdirSync(workspace);
  } else {
    git(root, ["clone", "--local", origin, workspace]);
    const next = "new tip\n";
    git(
      origin,
      ["fast-import", "--quiet"],
      `commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1800000000 +0000\ndata 3\nnew\nfrom ${base}\nM 100644 inline history.txt\ndata ${next.length}\n${next}\n`,
    );
  }
  const missing = git(origin, ["rev-parse", "HEAD"]);
  const sample = async (
    lane: string,
    guarded: boolean,
    args: string[],
    expectedCode: number,
    extraEnv: NodeJS.ProcessEnv = {},
  ) => {
    const index = rows.length;
    const metadata = path.join(root, `sample-${index}.git`);
    cpSync(path.join(template, ".git"), metadata, { recursive: true });
    let gitDir = metadata;
    const shallowFile = path.join(metadata, "shallow");
    const shallowBefore = existsSync(shallowFile) ? readFileSync(shallowFile, "utf8") : "";
    if (sharedShallow || historyBlobs) {
      const linked = path.join(root, `linked-${index}`);
      git(root, [
        "--git-dir",
        metadata,
        "worktree",
        "add",
        "--detach",
        "--no-checkout",
        linked,
        "HEAD",
      ]);
      gitDir = git(linked, ["rev-parse", "--absolute-git-dir"]);
    }
    if (historyBlobs && values.warm && !showPatch) {
      const missingBlobs = git(root, [
        "--git-dir",
        gitDir,
        "rev-list",
        "--objects",
        "--missing=print",
        "HEAD",
        ...(pickaxe ? [] : ["--", "history.txt"]),
      ])
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .map((line) => line.slice(1));
      git(
        root,
        [
          "--git-dir",
          gitDir,
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "--quiet",
          "--filter=blob:none",
          "--no-auto-maintenance",
          "--no-tags",
          "--no-write-fetch-head",
          "origin",
          "--stdin",
        ],
        `${missingBlobs.join("\n")}\n`,
      );
    }
    const trace = path.join(root, `trace-${index}.jsonl`);
    const packTrace = path.join(root, `trace-${index}.pack`);
    const allocationLog = path.join(root, `allocations-${index}.jsonl`);
    const packsBefore = new Set(readdirSync(path.join(metadata, "objects/pack")));
    const sampleEnv = {
      ...env,
      PATH:
        guarded || sharedShallow || historyBlobs
          ? `${guarded ? bin : baselineBin}${path.delimiter}${env.PATH}`
          : env.PATH,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: workspace,
      GIT_TRACE2_EVENT: trace,
      GIT_TRACE_PACKFILE: packTrace,
      ...(values["allocation-preload"]
        ? {
            LD_PRELOAD: values["allocation-preload"],
            OPENCLAW_ALLOC_TARGET: "git",
            OPENCLAW_ALLOC_LOG: allocationLog,
          }
        : {}),
      ...extraEnv,
    };
    const load = os.loadavg();
    const started = performance.now();
    const timedArgs = [process.platform === "darwin" ? "-l" : "-v", "git", ...args];
    const result = showPatch
      ? await measurePatch(timedArgs, sampleEnv)
      : spawnSync("/usr/bin/time", timedArgs, {
          cwd: workspace,
          env: sampleEnv,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
    const wallMs = performance.now() - started;
    if (result.status !== expectedCode) {
      throw new Error(`${lane}: exit ${result.status}, expected ${expectedCode}: ${result.stderr}`);
    }
    const events = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { event?: string; argv?: string[]; key?: string; value?: string },
      );
    const time = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(result.stderr);
    const user = /User time \(seconds\): ([\d.]+)/.exec(result.stderr);
    const system = /System time \(seconds\): ([\d.]+)/.exec(result.stderr);
    const rss =
      /([\d]+)\s+maximum resident set size/.exec(result.stderr) ??
      /Maximum resident set size \(kbytes\): (\d+)/.exec(result.stderr);
    const allocations = existsSync(allocationLog)
      ? readFileSync(allocationLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { calls: number; requestedBytes: number })
      : [];
    if (values["allocation-preload"] && allocations.length === 0) {
      throw new Error("Allocation preload produced no Git process receipts");
    }
    const row: Sample = {
      lane,
      wallMs,
      cpuMs: time
        ? (Number(time[2]) + Number(time[3])) * 1000
        : (Number(user?.[1]) + Number(system?.[1])) * 1000,
      maxRssBytes: Number(rss?.[1]) * (process.platform === "darwin" ? 1 : 1024),
      packBytes: existsSync(packTrace) ? statSync(packTrace).size : 0,
      offeredObjects: events
        .filter((event) => event.event === "data" && event.key === "write_pack_file/wrote")
        .reduce((sum, event) => sum + Number(event.value), 0),
      fetchChildren: events.filter(
        (event) => event.event === "child_start" && event.argv?.includes("fetch"),
      ).length,
      gitStarts: events.filter((event) => event.event === "start").length,
      transports: events.filter(
        (event) =>
          event.event === "child_start" && event.argv?.some((arg) => arg.includes("upload-pack")),
      ).length,
      shallowChanged: Number(
        shallowBefore !== (existsSync(shallowFile) ? readFileSync(shallowFile, "utf8") : ""),
      ),
      exitCode: result.status,
      hint: result.stderr.includes("OpenClaw:"),
      newPacks: readdirSync(path.join(metadata, "objects/pack")).filter(
        (name) => name.endsWith(".pack") && !packsBefore.has(name),
      ).length,
      newPromisorPacks: readdirSync(path.join(metadata, "objects/pack")).filter(
        (name) => name.endsWith(".promisor") && !packsBefore.has(name),
      ).length,
      outputSha256:
        "outputSha256" in result
          ? result.outputSha256
          : createHash("sha256").update(result.stdout).digest("hex"),
      allocationCalls: allocations.reduce((sum, receipt) => sum + receipt.calls, 0),
      allocationRequestedBytes: allocations.reduce(
        (sum, receipt) => sum + receipt.requestedBytes,
        0,
      ),
      load,
    };
    rows.push(row);
    report(
      `${lane}: ${wallMs.toFixed(1)} ms; ${row.cpuMs.toFixed(1)} reported CPU ms; ${row.newPacks} packs; ${row.offeredObjects} objects; ${row.packBytes} pack bytes`,
    );
    rmSync(metadata, { recursive: true });
    return row;
  };
  if (historyBlobs) {
    report(
      showPatch
        ? "Rule: identical patch with one context line, no transfer and lower peak RSS."
        : boundedHistory
          ? "Rule: oversized cold searches refuse with guidance and zero new packs/transports; hydrated searches preserve output. A/A controls use the baseline shim twice."
          : "Rule: identical output and object counts; many promisor packs become bounded batches; lower wall/CPU without >20% regression. A/A controls use the baseline shim twice.",
    );
    const commands = showPatch ? ["show"] : pickaxe ? ["pickaxe"] : ["log", "blame"];
    for (const command of commands) {
      const args =
        command === "show"
          ? ["-C", ".", "show", "-U1", base]
          : command === "pickaxe"
            ? boundedHistory
              ? ["log", "--oneline", "-S", "selectThemeSettings"]
              : ["log", "--oneline", "-S", historyRepository ? "gateway" : "history 100", "HEAD"]
            : command === "log"
              ? ["log", "-p", "--format=%H", "HEAD", "--", "history.txt"]
              : ["blame", "--line-porcelain", "HEAD", "--", "history.txt"];
      for (const control of values["aa-only"]
        ? [true]
        : values["ab-only"]
          ? [false]
          : [true, false]) {
        for (let index = 0; index < samples; index++) {
          const runSample = (candidate: boolean) =>
            sample(
              `${command}-${control ? "AA" : "AB"}-${candidate ? "B" : "A"}`,
              candidate && !control,
              args,
              boundedHistory && candidate && !control && !values.warm ? 2 : 0,
            );
          const first = await runSample(index % 2 === 1);
          const second = await runSample(index % 2 === 0);
          if (
            showPatch &&
            [first, second].some((row) => row.fetchChildren || row.transports || row.newPacks)
          ) {
            throw new Error("Warm patch read fetched objects");
          }
          if (boundedHistory && !control && !values.warm) {
            const guarded = index % 2 === 1 ? first : second;
            if (guarded.newPacks || guarded.transports || !guarded.hint) {
              throw new Error(
                "Oversized content search must stop without fetching and give guidance",
              );
            }
          } else if (first.outputSha256 !== second.outputSha256) {
            throw new Error(`${command}: baseline and candidate output differs`);
          }
        }
      }
    }
  } else if (sharedShallow) {
    report(
      "Rule: shared shallow writes and transport 1→0; normal commands add no Git starts; disclose A/A timing controls",
    );
    for (let index = 0; index < samples; index++) {
      const args = ["fetch", "-q", "--deepen=4000", "origin", "main"];
      const before = await sample("deepen-baseline", false, args, 0);
      const after = await sample("deepen-guarded", true, args, 2);
      if (
        before.shallowChanged !== 1 ||
        before.transports !== 1 ||
        before.offeredObjects < 4000 ||
        after.shallowChanged !== 0 ||
        after.transports !== 0 ||
        after.packBytes !== 0 ||
        !after.hint
      ) {
        throw new Error("Shared shallow boundary contract failed");
      }
      const control = ["fetch", "-q", "origin", "main"];
      const a1 = await sample("fetch-A1", false, control, 0);
      const a2 = await sample("fetch-A2", false, control, 0);
      const b = await sample("fetch-guarded", true, control, 0);
      if (
        a1.shallowChanged ||
        a2.shallowChanged ||
        b.shallowChanged ||
        a1.gitStarts !== b.gitStarts
      ) {
        throw new Error("Normal fetch changed its boundary or added Git starts");
      }
    }
  } else {
    report("Fixture prepared; interleaved absent-object samples");
    for (let index = 0; index < samples; index++) {
      const before = await sample("missing-baseline", false, ["cat-file", "-t", missing], 0);
      const after = await sample("missing-guarded", true, ["cat-file", "-t", missing], 128);
      if (
        before.fetchChildren !== 1 ||
        before.offeredObjects < commits ||
        after.fetchChildren !== 0 ||
        after.packBytes !== 0 ||
        !after.hint
      ) {
        throw new Error("Missing-object count contract failed");
      }
    }
    for (let index = 0; index < samples; index++) {
      await sample("present-A1", false, ["cat-file", "-t", base], 0);
      await sample("present-A2", false, ["cat-file", "-t", base], 0);
      await sample("present-guarded", true, ["cat-file", "-t", base], 0);
      await sample("blob-baseline", false, ["show", "HEAD:files/0/file-0.txt"], 0);
      await sample("blob-guarded", true, ["show", "HEAD:files/0/file-0.txt"], 0);
      await sample(
        "explicit-guarded",
        true,
        ["fetch", "origin", missing, "--negotiation-tip=origin/main"],
        0,
      );
    }
    for (const [name, args] of [
      ["show", ["show", "HEAD~1:history.txt"]],
      ["log", ["log", "-p", "-2", "--", "history.txt"]],
      ["blame", ["blame", "HEAD", "--", "history.txt"]],
      ["diff", ["diff", "HEAD~1", "HEAD", "--", "history.txt"]],
    ] as const) {
      const disabled = await sample(`global-no-lazy-${name}`, false, [...args], 128, {
        GIT_NO_LAZY_FETCH: "1",
      });
      if (disabled.fetchChildren !== 0 || disabled.packBytes !== 0) {
        throw new Error("Global no-lazy control fetched objects");
      }
      await sample(`history-guarded-${name}`, true, [...args], 0);
    }
  }
  const stats = (numbers: number[]) => {
    const sorted = numbers.toSorted((left, right) => left - right);
    return {
      median: sorted[Math.floor(sorted.length / 2)],
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
      min: sorted[0],
      max: sorted.at(-1),
    };
  };
  const lanes = [...new Set(rows.map((row) => row.lane))];
  const summary = Object.fromEntries(
    lanes.map((lane) => [
      lane,
      Object.fromEntries(
        (
          [
            "wallMs",
            "cpuMs",
            "maxRssBytes",
            "packBytes",
            "offeredObjects",
            "fetchChildren",
            "gitStarts",
            "transports",
            "shallowChanged",
            "newPacks",
            "newPromisorPacks",
            "allocationCalls",
            "allocationRequestedBytes",
          ] as const
        ).map((metric) => [
          metric,
          stats(rows.filter((row) => row.lane === lane).map((row) => row[metric])),
        ]),
      ),
    ]),
  );
  process.stdout.write(
    JSON.stringify(
      {
        gitVersion: git(root, ["--version"]),
        mode: showPatch
          ? "show-patch"
          : pickaxe
            ? "pickaxe"
            : historyBlobs
              ? "history-blobs"
              : sharedShallow
                ? "shared-shallow"
                : "missing-commit",
        warm: values.warm === true,
        allocationInstrumented: Boolean(values["allocation-preload"]),
        baselineShimSha256:
          sharedShallow || historyBlobs
            ? createHash("sha256").update(readFileSync(baselineShimPath)).digest("hex")
            : undefined,
        shimSha256: createHash("sha256")
          .update(readFileSync(path.join(bin, "git")))
          .digest("hex"),
        platform: process.platform,
        cpuScope:
          process.platform === "darwin"
            ? "post-exec command CPU; pre-exec shim children excluded by Darwin time"
            : "command tree CPU",
        historyRepository,
        files: historyRepository ? undefined : files + 1,
        workingTreeBytes: historyRepository ? 0 : files * content.length + history.length,
        commits: historyRepository
          ? Number(git(template, ["rev-list", "--count", "HEAD"]))
          : commits + 1,
        samples,
        summary,
        rows,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
