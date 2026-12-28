import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../../scripts/control-ui-transcript-paint-classify.mjs", import.meta.url),
);
const fixtures = fileURLToPath(
  new URL("../fixtures/control-ui-transcript-paint/", import.meta.url),
);
const nativeTools = ["magick", "ffmpeg"].every(
  (command) => spawnSync(command, ["-version"]).status === 0,
);

function run(source: string, output: string, ...options: string[]) {
  return spawnSync("node", [script, source, output, ...options], { encoding: "utf8" });
}

function readJson<T = Record<string, unknown>>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function withoutIdentity(record: Record<string, unknown>) {
  const { classifierHash: _hash, sourceSignature: _signature, source: _source, ...rest } = record;
  return rest;
}

function withFixture(runFixture: (source: string, output: string) => void) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-paint-"));
  try {
    const source = path.join(directory, "input");
    fs.mkdirSync(source);
    const audits = readJson<
      Record<string, { images: { file: string }[]; paintCalibrations?: { file: string }[] }>
    >(path.join(fixtures, "audits.json"));
    const images = readJson<Record<string, string[]>>(path.join(fixtures, "images.json"));
    for (const [name, audit] of Object.entries(audits)) {
      const stem = name.replace(/\.transcript-layout\.json$/, "");
      fs.writeFileSync(path.join(source, name), JSON.stringify(audit));
      const frames = path.join(source, stem + ".transcript-frames");
      fs.mkdirSync(frames);
      for (const [index, image] of audit.images.entries()) {
        fs.copyFileSync(path.join(fixtures, images[stem][index]), path.join(frames, image.file));
      }
      for (const calibration of audit.paintCalibrations ?? []) {
        fs.copyFileSync(path.join(fixtures, calibration.file), path.join(frames, calibration.file));
      }
    }
    fs.copyFileSync(
      path.join(fixtures, "observations.jsonl"),
      path.join(source, "observations.jsonl"),
    );
    runFixture(source, path.join(directory, "output"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

describe("transcript paint classifier CLI", () => {
  it.each([
    [["--wat"], 2],
    [["--baseline"], 2],
    [["--baseline", "bad"], 2],
    [["--expected-bundles", "bad"], 1],
    [["--help=0"], 2],
  ])("preserves argument error status for %j", (options, status) => {
    expect(run("input", "output", ...options).status).toBe(status);
  });

  it.each(["--baseline=-1", "--baseline -1"])(
    "validates separate and equals negative baselines: %s",
    (option) => {
      const result = run("input", "output", ...option.split(" "));
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("--baseline must be included in --expected-bundles");
    },
  );

  it("rejects an absent baseline and refuses to overwrite the input directory", () => {
    const baseline = run("input", "output", "--expected-bundles", "1");
    expect(baseline.status).toBe(2);
    expect(baseline.stderr).toContain("--baseline must be included in --expected-bundles");
    const same = run("input", "input");
    expect(same.status).toBe(2);
    expect(same.stderr).toContain("output must differ from source to preserve benchmark JSON");
  });

  it.skipIf(!nativeTools)(
    "preserves the Python v1 results on rendered JPEGs through both native decoders",
    () => {
      withFixture((source, output) => {
        const result = run(source, output);
        expect(result.stderr).not.toContain("FAILED");
        expect(result.status, result.stderr).toBe(0);
        const expected = readJson(path.join(fixtures, "expected.json"));
        const hash = createHash("sha256").update(fs.readFileSync(script)).digest("hex");
        for (const [name, golden] of Object.entries(expected)) {
          const text = fs.readFileSync(path.join(output, name), "utf8");
          const actual = readJson(path.join(output, name));
          expect(actual.classifierHash).toBe(hash);
          expect(text).toContain('"preciseSequence": 9007199254740993');
          expect(text).toContain('"pair": 9007199254740995');
          if (name === "summary.json") {
            const { classifierHash: _hash, observations, ...summary } = actual;
            expect({
              ...summary,
              observations: (observations as Record<string, unknown>[]).map(withoutIdentity),
            }).toEqual(golden);
          } else {
            const audit = path.join(source, name.replace(/\.json$/, ".transcript-layout.json"));
            const stat = fs.statSync(audit, { bigint: true });
            const signature = /"sourceSignature":\s*\[\s*(\d+),\s*(\d+)\s*\]/.exec(text);
            expect(signature).not.toBeNull();
            expect(signature!.slice(1).map(BigInt)).toEqual([stat.size, stat.mtimeNs]);
            expect(actual.source).toBe(fs.realpathSync(audit));
            expect(withoutIdentity(actual)).toEqual(golden);
          }
        }
        for (const name of fs.readdirSync(source)) {
          if (
            name.endsWith(".transcript-layout.json") &&
            name !== "marked-c.transcript-layout.json"
          ) {
            fs.unlinkSync(path.join(source, name));
          }
        }
        const metadata = fs
          .readFileSync(path.join(source, "observations.jsonl"), "utf8")
          .split("\n")
          .find((line) => line && JSON.parse(line).artifactPrefix === "marked-c")!;
        fs.writeFileSync(path.join(source, "observations.jsonl"), metadata + "\n");
        const single = path.join(output, "single");
        expect(run(source, single, "--expected-bundles", "0", "--baseline", "0").status).toBe(0);
        expect(readJson(path.join(single, "summary.json"))).toMatchObject({
          expectedBundles: [0],
          matchedArms: [expect.objectContaining({ bundle: 0, observations: 1 })],
          pairs: [expect.objectContaining({ complete: true, comparisons: [] })],
        });
      });
    },
    20_000,
  );

  it.each(['{"status":"passed"}', "true"])(
    "rejects nonempty metadata %s without its artifact identity before creating output",
    (metadata) => {
      withFixture((source, output) => {
        fs.writeFileSync(path.join(source, "observations.jsonl"), metadata + "\n");
        const result = run(source, output);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("observation metadata requires artifactPrefix");
        expect(fs.existsSync(output)).toBe(false);
      });
    },
  );

  it.skipIf(!nativeTools).each(["bundle", "pair"])(
    "does not summarize valid observations missing %s",
    (field) => {
      withFixture((source, output) => {
        for (const name of fs.readdirSync(source)) {
          if (
            name.endsWith(".transcript-layout.json") &&
            name !== "marked-c.transcript-layout.json"
          ) {
            fs.unlinkSync(path.join(source, name));
          }
        }
        const metadata = fs
          .readFileSync(path.join(source, "observations.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .find((record) => record.artifactPrefix === "marked-c")!;
        delete metadata[field];
        fs.writeFileSync(path.join(source, "observations.jsonl"), JSON.stringify(metadata) + "\n");
        const result = run(source, output, "--expected-bundles", "0");
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("observation metadata requires " + field);
        expect(fs.existsSync(path.join(output, "marked-c.json"))).toBe(true);
        expect(fs.existsSync(path.join(output, "summary.json"))).toBe(false);

        const auditPath = path.join(source, "marked-c.transcript-layout.json");
        const audit = readJson(auditPath);
        audit.input = [];
        fs.writeFileSync(auditPath, JSON.stringify(audit));
        expect(run(source, output, "--expected-bundles", "0").status).toBe(1);
        expect(readJson(path.join(output, "summary.json"))).toMatchObject({
          arms: [],
          pairs: [],
          failures: [],
        });

        metadata.status = "failed";
        fs.writeFileSync(path.join(source, "observations.jsonl"), JSON.stringify(metadata) + "\n");
        expect(run(source, output, "--expected-bundles", "0").status).toBe(1);
        expect(readJson(path.join(output, "summary.json"))).toMatchObject({
          observations: [],
          arms: [],
          pairs: [],
          failures: [{ stem: "marked-c", error: "scenario did not pass" }],
        });
      });
    },
    20_000,
  );

  it.skipIf(!nativeTools)(
    "reports rejected captures and empty trajectories with a failing exit",
    () => {
      withFixture((source, output) => {
        const files = fs
          .readdirSync(source)
          .filter((name) => name.endsWith(".transcript-layout.json"));
        for (const name of files) {
          const file = path.join(source, name);
          const audit = readJson(file);
          if (name === "pixels-scroll.transcript-layout.json") {
            audit.input = [];
          } else {
            audit.droppedImages = 1;
          }
          fs.writeFileSync(file, JSON.stringify(audit));
        }
        const result = run(source, output, "--expected-bundles", "0");
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("[control-ui-transcript-paint-classify] FAILED (exit 1)");
        expect(readJson(path.join(output, "summary.json"))).toMatchObject({
          expectedBundles: [0],
          observations: [
            expect.objectContaining({
              valid: false,
              invalidReasons: ["no captures in active trajectory"],
            }),
          ],
          arms: [],
          pairs: [],
          failures: expect.arrayContaining([
            expect.objectContaining({
              error: "capture/probe dropped observations or reported errors",
            }),
          ]),
        });
      });
    },
    20_000,
  );
});
