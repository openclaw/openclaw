import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { spawnNodeEvalSync } from "../test-utils/node-process.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { storageProcessTestEntrypoints } from "./storage-process-runtime.test-support.js";
import { resolvePreferredOpenClawTmpDir } from "./tmp-openclaw-dir.js";
import { readUpdateDatabaseGenerationPair } from "./update-database-generations.js";
import {
  captureUpdateDoctorConfigWrites,
  consumeUpdatePostInstallDoctorResult,
  createDeferredConfiguredPluginRepairDoctorResult,
  createUpdatePostInstallDoctorResultPath,
  normalizeUpdatePostInstallDoctorWarnings,
  recordUpdateDoctorConfigMigration,
  recordUpdateDoctorConfigWriteRefusal,
  writeUpdatePostInstallDoctorResult,
  UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV,
} from "./update-doctor-result.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const resultPaths: string[] = [];
function resultFile() {
  const file = createUpdatePostInstallDoctorResultPath();
  resultPaths.push(file);
  return file;
}

async function consume(file: string, expected: unknown) {
  await expect(consumeUpdatePostInstallDoctorResult(file)).resolves.toEqual(expected);
  await expect(fs.access(file)).rejects.toThrow();
}

async function consumeRaw(result: unknown, expected: unknown) {
  const file = resultFile();
  await fs.writeFile(file, JSON.stringify(result), { encoding: "utf8", mode: 0o600, flag: "wx" });
  await consume(file, expected);
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(resultPaths.splice(0).map((resultPath) => fs.rm(resultPath, { force: true })));
});

it("carries digest evidence between the shipped bridge's Doctor capture workers", async () => {
  const dir = dirs.make("doctor-capture-reads-");
  const file = path.join(dir, "fixture.sqlite");
  const log = path.join(dir, "source-reads");
  const preload = path.join(dir, "observe.mjs");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE example(value BLOB); INSERT INTO example VALUES(zeroblob(131072))");
  db.close();
  const stat = await fs.stat(file, { bigint: true });
  const input = readUpdateDatabaseGenerationPair([file]).committed;
  // Measure only this file's hash reads; native SQLite admission remains enabled.
  await fs.writeFile(
    preload,
    [
      'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";',
      "const now = Date.now; Date.now = () => now() + 3000;",
      "const read = fs.readSync; fs.readSync = (fd, ...args) => {",
      "const count = read(fd, ...args); const stat = fs.fstatSync(fd, {bigint:true});",
      "if (count && stat.dev === " +
        stat.dev +
        "n && stat.ino === " +
        stat.ino +
        "n) fs.appendFileSync(" +
        JSON.stringify(log) +
        ', count + ",");',
      "return count; }; syncBuiltinESMExports();",
    ].join("\n"),
  );
  const entry = resolveRuntimeWorkerUrl(storageProcessTestEntrypoints.updateDoctorResult);
  const root = fileURLToPath(new URL("../../", entry));
  const child = spawnNodeEvalSync(
    [
      'import fs from "node:fs";',
      "import { createUpdateDoctorDatabaseWriteCapture as capture } from " +
        JSON.stringify(entry.href) +
        ";",
      "const options = {env: process.env, root: " +
        JSON.stringify(root) +
        ", signal: new AbortController().signal, warn: message => { throw Error(message); }};",
      "const make = () => capture(" + JSON.stringify(input) + ", options), first = make();",
      "const log = " + JSON.stringify(log) + "; const counts = [];",
      "for (const read of [() => first.admit(), () => first.settle(), () => make().admit()]) {",
      'fs.writeFileSync(log, ""); await read(); counts.push(fs.readFileSync(log, "utf8").split(",").reduce((n,s) => n+Number(s),0)); }',
      "console.log(JSON.stringify({counts, unchanged: first.receipt?.unchanged}));",
    ].join("\n"),
    {
      env: {
        ...process.env,
        HOME: dir,
        OPENCLAW_STATE_DIR: dir,
        TMPDIR: dir,
        FS_SAFE_NATIVE_MODE: "off",
        NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
      },
      timeout: 30000,
    },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({
    counts: [2 * Number(stat.size), 0, 2 * Number(stat.size)],
    unchanged: true,
  });
});

describe("post-install doctor result IPC", () => {
  it.each(["file", "stdout"])("round-trips advisory evidence over %s", async (destination) => {
    const result = {
      ...createDeferredConfiguredPluginRepairDoctorResult(["deferred repair"]),
      configHash: "b".repeat(64),
      warnings: ["plugin/example: version probe timed out"],
      deferredInspectionCheckIds: ["core/doctor/new-target-inspection", "target:Inspection_Check"],
    };
    if (destination === "stdout") {
      const output: string[] = [];
      vi.stubEnv("VITEST", "false");
      const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      });
      try {
        await writeUpdatePostInstallDoctorResult({ resultPath: "-", result });
      } finally {
        write.mockRestore();
      }
      expect(output.join("")).toMatch(
        new RegExp(`^${UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV}=`),
      );
      expect(JSON.parse(output.join("").split("=").slice(1).join("="))).toEqual(result);
      return;
    }
    const resultPath = resultFile();
    await writeUpdatePostInstallDoctorResult({ resultPath, result });

    await consume(resultPath, result);
  });

  it("bounds distinct warnings before writing and after reading", async () => {
    const resultPath = resultFile();
    const warnings = [
      "   ",
      ...Array.from({ length: 40 }, (_, index) => `Warning ${index}. ${"x".repeat(600)}`),
    ];
    const expected = Array.from({ length: 32 }, (_, index) => `Warning ${index}. …`);
    const repeatedWarnings = warnings.flatMap((warning) => [warning, ` ${warning} `]);

    await writeUpdatePostInstallDoctorResult({
      resultPath,
      result: { status: "ok", warnings: repeatedWarnings },
    });
    const bounded = { status: "ok", warnings: expected };
    expect(JSON.parse(await fs.readFile(resultPath, "utf8"))).toEqual(bounded);
    await consume(resultPath, bounded);

    await consumeRaw({ status: "ok", warnings: repeatedWarnings }, bounded);
  });

  it("bounds warnings at complete sentences or fields instead of cutting recovery advice", () => {
    const first = "Doctor and plugin maintenance remain pending.";
    const detail = `Owner: ${"x".repeat(480)}. Stop the Gateway through its service manager before retrying.`;
    expect(normalizeUpdatePostInstallDoctorWarnings([`${first} ${detail}`, "   "])).toEqual([
      `${first} …`,
    ]);
    expect(normalizeUpdatePostInstallDoctorWarnings([`pid: 4242\n${"y".repeat(600)}`])).toEqual([
      "pid: 4242 …",
    ]);
    expect(normalizeUpdatePostInstallDoctorWarnings([`${"w".repeat(499)}🤔`])).toEqual([
      "Warning detail omitted because it exceeds the display limit.",
    ]);
    const [bounded] = normalizeUpdatePostInstallDoctorWarnings([`${"w".repeat(498)}. More text.`]);
    expect(bounded).toBe("Warning detail omitted because it exceeds the display limit.");
  });

  it("keeps a complete leading field when its description exceeds the warning limit", () => {
    const field = "/state/external-agent/openclaw-agent.sqlite:";
    const warning = `${field} ${"verify the workspace before restoring the agent ".repeat(20)}`;
    expect(normalizeUpdatePostInstallDoctorWarnings([warning])).toEqual([`${field} …`]);
  });

  it("keeps a complete diagnostic code after a long source path", () => {
    const sourcePath = `/state/${"profile/".repeat(24)}sessions.json`;
    const field = `${sourcePath}: [retained_plugin_receipt_superseded]`;
    const warning = `${field} ${"verify the source before restoring the agent ".repeat(20)}`;
    expect(normalizeUpdatePostInstallDoctorWarnings([warning])).toEqual([`${field} …`]);
  });

  it.each([
    { ids: "missing-array" },
    { ids: [" "] },
    { ids: Array.from({ length: 129 }, () => "core/doctor/example") },
    { ids: [`core/doctor/${"x".repeat(256)}`] },
  ])(
    "keeps malformed selector evidence unknown without changing Doctor status ($ids)",
    async ({ ids }) => {
      await consumeRaw({ status: "ok", deferredInspectionCheckIds: ids }, { status: "ok" });
    },
  );

  it("keeps committed migration notes and the first refusal scoped to one Doctor run", async () => {
    const refusal = {
      reason: "include-ownership",
      message: "Repair the included file.",
      keys: ["tools", "agents", "tools"],
    };
    await captureUpdateDoctorConfigWrites("/synthetic/openclaw.json", async (capture) => {
      recordUpdateDoctorConfigMigration("Moved legacy agent entries.");
      recordUpdateDoctorConfigMigration("Moved legacy agent entries.");
      recordUpdateDoctorConfigWriteRefusal(refusal);
      recordUpdateDoctorConfigWriteRefusal({
        reason: "validation",
        message: "Later refusal.",
        keys: [],
      });
      expect(capture.configChanges).toEqual([
        { kind: "migration", message: "Moved legacy agent entries." },
      ]);
      expect(capture.configWriteRefusal).toEqual({ ...refusal, keys: ["agents", "tools"] });
    });
    await captureUpdateDoctorConfigWrites("/synthetic/other.json", async (capture) => {
      expect(capture.configChanges).toEqual([]);
      expect(capture.configWriteRefusal).toBeUndefined();
    });
  });

  it("rejects result paths outside the secure OpenClaw temp root", async () => {
    const tempRoot = resolvePreferredOpenClawTmpDir();
    const resultPath = path.join(
      `${tempRoot}-outside`,
      `openclaw-update-doctor-${process.pid}-00000000-0000-4000-8000-000000000000.json`,
    );

    await expect(
      writeUpdatePostInstallDoctorResult({
        resultPath,
        result: createDeferredConfiguredPluginRepairDoctorResult(["deferred repair"]),
      }),
    ).rejects.toThrow("Unsafe post-install doctor result path");
    await expect(fs.access(resultPath)).rejects.toThrow();
  });

  it("rejects malformed advisory payloads and consumes the file", async () => {
    await consumeRaw(
      {
        status: "advisory",
        advisory: {
          kind: "package-post-install-doctor",
          reason: "deferred-configured-plugin-repair",
          message: "forged advisory",
          details: [],
        },
      },
      null,
    );
  });
});
