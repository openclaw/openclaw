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

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function withoutIdentity(record: Record<string, unknown>) {
  const { classifierHash: _hash, sourceSignature: _signature, source: _source, ...rest } = record;
  return rest;
}

function withDirectory(runFixture: (directory: string) => void) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-paint-"));
  try {
    runFixture(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function withFixture(
  runFixture: (source: string, output: string) => void,
  stems?: readonly string[],
) {
  withDirectory((directory) => {
    const source = path.join(directory, "input");
    fs.mkdirSync(source);
    const audits = readJson(path.join(fixtures, "audits.json")) as Record<
      string,
      { images: { file: string }[]; paintCalibrations?: { file: string }[] }
    >;
    const images = readJson(path.join(fixtures, "images.json")) as Record<string, string[]>;
    for (const [name, audit] of Object.entries(audits)) {
      const stem = name.replace(/\.transcript-layout\.json$/, "");
      if (stems && !stems.includes(stem)) {
        continue;
      }
      fs.writeFileSync(path.join(source, name), JSON.stringify(audit));
      const frames = path.join(source, stem + ".transcript-frames");
      fs.mkdirSync(frames);
      for (const [index, image] of audit.images.entries()) {
        const filename = images[stem]?.[index];
        if (filename === undefined) {
          throw new Error(`Missing JPEG fixture for ${stem} at index ${index}`);
        }
        fs.copyFileSync(path.join(fixtures, filename), path.join(frames, image.file));
      }
      for (const calibration of audit.paintCalibrations ?? []) {
        fs.copyFileSync(path.join(fixtures, calibration.file), path.join(frames, calibration.file));
      }
    }
    const metadata = fs.readFileSync(path.join(fixtures, "observations.jsonl"), "utf8");
    fs.writeFileSync(
      path.join(source, "observations.jsonl"),
      stems
        ? metadata
            .split("\n")
            .filter((line) => line && stems.includes(JSON.parse(line).artifactPrefix))
            .join("\n") + "\n"
        : metadata,
    );
    runFixture(source, path.join(directory, "output"));
  });
}

function withLinkedPaths(
  runFixture: (paths: {
    directory: string;
    source: string;
    reports: string;
    reportRoots: string[];
  }) => void,
) {
  withDirectory((directory) => {
    const work = path.join(directory, "work");
    const target = path.join(directory, "runs", "run");
    fs.mkdirSync(path.join(target, "child"), { recursive: true });
    for (const [root, stem] of [
      [work, "lexical"],
      [target, "linked"],
    ] as const) {
      fs.mkdirSync(path.join(root, "capture"), { recursive: true });
      fs.mkdirSync(path.join(root, "reports", "existing"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "capture", "observations.jsonl"),
        JSON.stringify({ artifactPrefix: stem, status: "failed" }) + "\n",
      );
    }
    const link = path.join(work, "link");
    fs.symlinkSync(
      path.join(target, "child"),
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    runFixture({
      directory,
      source: link + path.sep + ".." + path.sep + "capture",
      reports: link + path.sep + ".." + path.sep + "reports",
      reportRoots: [path.join(work, "reports"), path.join(target, "reports")],
    });
  });
}

function invalidText(text: string, kind: "malformed UTF-8" | "BOM", marker: string) {
  if (kind === "BOM") {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
  }
  const bytes = Buffer.from(text);
  const offset = bytes.indexOf(marker);
  if (offset < 0) {
    throw new Error(`Missing encoding fixture marker: ${marker}`);
  }
  bytes[offset] = 0xff;
  return bytes;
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

  it.each(["existing", "missing/deep", "missing/../parent"])(
    "uses native symlink and parent traversal for input and output: %s",
    (suffix) => {
      withLinkedPaths(({ source, reports, reportRoots }) => {
        const metadata = readJson(source + path.sep + "observations.jsonl");
        const output = reports + path.sep + suffix.replaceAll("/", path.sep);
        const result = run(source, output);
        expect(result.status, result.stderr).toBe(1);
        expect(readJson(output + path.sep + "summary.json")).toMatchObject({
          failures: [
            { stem: metadata.artifactPrefix, error: "observation has no transcript layout audit" },
          ],
        });
        expect(
          reportRoots.filter((root) => fs.existsSync(path.join(root, suffix, "summary.json"))),
        ).toHaveLength(1);
        if (suffix === "missing/../parent") {
          expect(fs.existsSync(reports + path.sep + "missing")).toBe(process.platform !== "win32");
        }
      });
    },
  );

  it.each(["", "/missing/.."])(
    "rejects an input/output alias before creating missing parents: %s",
    (suffix) => {
      withLinkedPaths(({ source }) => {
        const result = run(
          fs.realpathSync.native(source),
          source + suffix.replaceAll("/", path.sep),
        );
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(
          "output must differ from source to preserve benchmark JSON",
        );
        expect(fs.existsSync(source + path.sep + "missing")).toBe(false);
        expect(fs.existsSync(source + path.sep + "summary.json")).toBe(false);
      });
    },
  );

  it.skipIf(process.platform !== "win32")("accepts same-drive relative input and output", () => {
    withDirectory((directory) => {
      const source = path.join(directory, "input");
      fs.mkdirSync(source);
      fs.writeFileSync(
        path.join(source, "observations.jsonl"),
        JSON.stringify({ artifactPrefix: "missing", status: "failed" }) + "\n",
      );
      const drive = path.parse(directory).root.slice(0, 2);
      const result = spawnSync("node", [script, `${drive}input`, `${drive}output`], {
        cwd: directory,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(1);
      expect(readJson(path.join(directory, "output", "summary.json"))).toMatchObject({
        failures: [{ stem: "missing", error: "observation has no transcript layout audit" }],
      });
    });
  });

  it.each(["missing", "missing/.."])(
    "retains native read failures through a missing input suffix: %s",
    (suffix) => {
      withLinkedPaths(({ directory, source }) => {
        const input = source + path.sep + suffix.replaceAll("/", path.sep);
        const output = path.join(directory, "output");
        const readable = fs.existsSync(input + path.sep + "observations.jsonl");
        const result = run(input, output);
        expect(result.status).toBe(1);
        expect(fs.existsSync(path.join(output, "summary.json"))).toBe(readable);
        expect(fs.existsSync(source + path.sep + "missing")).toBe(false);
        if (!readable) {
          expect(result.stderr).toContain("ENOENT");
        }
      });
    },
  );

  it.each(["relative", "absolute"])(
    "rejects an output alias through a dangling %s symlink before creating its target",
    (kind) => {
      withLinkedPaths(({ source }) => {
        const capture = fs.realpathSync.native(source);
        const target = path.join(capture, "missing");
        const link = path.join(capture, "dangling");
        fs.symlinkSync(
          kind === "relative" ? "missing" : target,
          link,
          process.platform === "win32" ? "junction" : "dir",
        );
        const result = run(capture, link + path.sep + "..");
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(
          "output must differ from source to preserve benchmark JSON",
        );
        expect(fs.existsSync(target)).toBe(false);
        expect(fs.existsSync(path.join(capture, "summary.json"))).toBe(false);
      });
    },
  );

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
            const exact = JSON.parse(text, (key, value, context?: { source: string }) =>
              key === "pair" ? context?.source : value,
            ) as { pairs: { pair: string }[] };
            expect(exact.pairs.length).toBeGreaterThan(0);
            for (const pair of exact.pairs) {
              expect(pair.pair).toBe("9007199254740995");
            }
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
            expect(actual.source).toBe(fs.realpathSync.native(audit));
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

  it.skipIf(!nativeTools || process.platform === "win32").each([false, true])(
    "reports the audit read through a symlink target with parent traversal (shadow: %s)",
    (shadow) => {
      withFixture(
        (source, output) => {
          const directory = path.dirname(source);
          const target = path.join(directory, "runs", "current");
          fs.mkdirSync(path.join(target, "child"), { recursive: true });
          const audit = path.join(source, "marked-c.transcript-layout.json");
          const actual = path.join(target, "audit.json");
          fs.renameSync(audit, actual);
          fs.symlinkSync(path.join(target, "child"), path.join(source, "link"));
          fs.symlinkSync("link/../audit.json", audit);
          if (shadow) {
            fs.writeFileSync(path.join(source, "audit.json"), "{}");
          }
          const result = run(source, output, "--expected-bundles", "0");
          expect(result.status, result.stderr).toBe(0);
          const text = fs.readFileSync(path.join(output, "marked-c.json"), "utf8");
          expect(JSON.parse(text).source).toBe(fs.realpathSync.native(actual));
          const stat = fs.statSync(actual, { bigint: true });
          const signature = /"sourceSignature":\s*\[\s*(\d+),\s*(\d+)\s*\]/.exec(text);
          expect(signature?.slice(1).map(BigInt)).toEqual([stat.size, stat.mtimeNs]);
          const summary = readJson(path.join(output, "summary.json"));
          expect(summary.failures).toEqual([]);
          expect(summary.observations).toEqual([
            expect.objectContaining({ source: fs.realpathSync.native(actual) }),
          ]);
        },
        ["marked-c"],
      );
    },
    20_000,
  );

  it.each(['{"status":"passed"}', "true"])(
    "rejects nonempty metadata %s without its artifact identity before creating output",
    (metadata) => {
      withDirectory((directory) => {
        const output = path.join(directory, "output");
        fs.writeFileSync(path.join(directory, "observations.jsonl"), metadata + "\n");
        const result = run(directory, output);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("observation metadata requires artifactPrefix");
        expect(fs.existsSync(output)).toBe(false);
      });
    },
  );

  it.each(["malformed UTF-8", "BOM"] as const)(
    "rejects %s in the observation index before creating output",
    (kind) => {
      withDirectory((directory) => {
        const output = path.join(directory, "output");
        const metadata = fs.readFileSync(path.join(fixtures, "observations.jsonl"), "utf8");
        fs.writeFileSync(
          path.join(directory, "observations.jsonl"),
          invalidText(metadata, kind, "synthetic"),
        );
        const result = run(directory, output);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(kind === "BOM" ? /JSON|Unexpected token/ : /utf-8/);
        expect(fs.existsSync(output)).toBe(false);
      });
    },
  );

  it.each(["malformed UTF-8", "BOM"] as const)(
    "records %s in an audit as an observation failure",
    (kind) => {
      withFixture(
        (source, output) => {
          const audit = path.join(source, "marked-c.transcript-layout.json");
          fs.writeFileSync(audit, invalidText(fs.readFileSync(audit, "utf8"), kind, "\ue000"));
          const result = run(source, output, "--expected-bundles", "0");
          expect(result.status).toBe(1);
          expect(fs.existsSync(path.join(output, "marked-c.json"))).toBe(false);
          expect(readJson(path.join(output, "summary.json"))).toMatchObject({
            observations: [],
            failures: [
              {
                stem: "marked-c",
                error: expect.stringMatching(kind === "BOM" ? /JSON|Unexpected token/ : /utf-8/),
              },
            ],
          });
        },
        ["marked-c"],
      );
    },
  );

  it.skipIf(!nativeTools)("preserves valid Unicode in comparison cells and audits", () => {
    withFixture(
      (source, output) => {
        const index = path.join(source, "observations.jsonl");
        const unicode = "配置 🦊";
        fs.writeFileSync(
          index,
          fs.readFileSync(index, "utf8").replaceAll('"synthetic"', JSON.stringify(unicode)),
        );
        const result = run(source, output, "--expected-bundles", "0");
        expect(result.status, result.stderr).toBe(0);
        expect(readJson(path.join(output, "marked-c.json"))).toMatchObject({
          metadata: { configuration: unicode },
        });
        expect(readJson(path.join(output, "summary.json"))).toMatchObject({
          failures: [],
          arms: [
            expect.objectContaining({ cell: expect.objectContaining({ configuration: unicode }) }),
          ],
        });
      },
      ["marked-c"],
    );
  });

  it.skipIf(!nativeTools).each(["bundle", "pair"])(
    "does not summarize valid observations missing %s",
    (field) => {
      withFixture(
        (source, output) => {
          const metadata = fs
            .readFileSync(path.join(source, "observations.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .find((record) => record.artifactPrefix === "marked-c")!;
          delete metadata[field];
          fs.writeFileSync(
            path.join(source, "observations.jsonl"),
            JSON.stringify(metadata) + "\n",
          );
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
          fs.writeFileSync(
            path.join(source, "observations.jsonl"),
            JSON.stringify(metadata) + "\n",
          );
          expect(run(source, output, "--expected-bundles", "0").status).toBe(1);
          expect(readJson(path.join(output, "summary.json"))).toMatchObject({
            observations: [],
            arms: [],
            pairs: [],
            failures: [{ stem: "marked-c", error: "scenario did not pass" }],
          });
        },
        ["marked-c"],
      );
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
