import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createTestRuntime, pathSetCommand, stderrText, stdoutText } from "./cli.test-support.js";

describe("openclaw path set YAML byte fidelity", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.each(["1.5", "1e-2", "1e21"])(
    "refuses %s for an explicit integer without writing",
    async (value) => {
      const file = join(tempDirs.make("oc-path-yaml-edit-"), "job.yaml");
      const before = "count: !!int 5 # workers\n";
      writeFileSync(file, before);
      const runtime = createTestRuntime();
      await pathSetCommand("oc://job.yaml/count", value, { file, json: true }, runtime);
      expect(runtime.exitCode).toBe(1);
      expect(JSON.parse(stdoutText(runtime))).toMatchObject({ ok: false, reason: "parse-error" });
      expect(readFileSync(file, "utf8")).toBe(before);
    },
  );

  it.each([
    ["!!int 5", "6", "!!int 6"],
    ["5", "1.5", "1.5"],
  ])("keeps compatible numeric edits for %s", async (initial, value, expected) => {
    const file = join(tempDirs.make("oc-path-yaml-edit-"), "job.yaml");
    writeFileSync(file, `count: ${initial}\n`);
    const runtime = createTestRuntime();
    await pathSetCommand("oc://job.yaml/count", value, { file, json: true }, runtime);
    expect(runtime.exitCode, stderrText(runtime)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(`count: ${expected}\n`);
  });

  it.each([
    { encoding: "BOM", bom: "\uFEFF", separator: "LF", eol: "\n" },
    { encoding: "BOM", bom: "\uFEFF", separator: "CRLF", eol: "\r\n" },
    { encoding: "no BOM", bom: "", separator: "LF", eol: "\n" },
    { encoding: "no BOM", bom: "", separator: "CRLF", eol: "\r\n" },
  ])(
    "writes only the selected YAML value bytes with $encoding and $separator",
    async ({ bom, eol }) => {
      const filePath = join(tempDirs.make("oc-path-yaml-edit-"), "workflow.yaml");
      const initialSeed = 0x7a11b0;
      let seed = initialSeed;
      function next() {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed >>> 16;
      }

      const labels = ["café", "珊瑚", "🦞"];
      for (let sample = 0; sample < 6; sample++) {
        const count = 2 + (next() % 4);
        const selected = next() % count;
        const suffix = next();
        const rows = Array.from({ length: count }, (_, index) => {
          const label = labels[next() % labels.length];
          return `  step-${index}: ${label}-${next()}`;
        });
        const replacement = `updated-${suffix}`;
        const header = [
          `# plan ${labels[sample % labels.length]}`,
          `id: 900719925474099${1 + 2 * (suffix % 5)}`,
          "steps:",
        ];
        const before = bom + [...header, ...rows, ""].join(eol);
        const afterRows = rows.with(selected, `  step-${selected}: ${replacement}`);
        const expected = bom + [...header, ...afterRows, ""].join(eol);
        const address = `oc://workflow.yaml/steps/step-${selected}`;
        writeFileSync(filePath, before);
        const runtime = createTestRuntime();
        await pathSetCommand(address, replacement, { file: filePath, json: true }, runtime);

        const context = `seed=0x${initialSeed.toString(16)} sample=${sample} ${address} input=${JSON.stringify(before)}`;
        expect(runtime.exitCode, `${context}: ${stdoutText(runtime)}${stderrText(runtime)}`).toBe(
          0,
        );
        expect(readFileSync(filePath).toString("hex"), context).toBe(
          Buffer.from(expected).toString("hex"),
        );
      }
    },
  );
  it.each([
    { style: "|-", eol: "\n" },
    { style: ">-", eol: "\n" },
    { style: "|-", eol: "\r\n" },
    { style: ">-", eol: "\r\n" },
  ])("clears a commented $style scalar with $eol line endings", async ({ style, eol }) => {
    const filePath = join(tempDirs.make("oc-path-empty-yaml-"), "workflow.yaml");
    const before = [
      "steps:",
      `  - id: ${style} # keep this comment`,
      "      old",
      "other: untouched",
      "",
    ].join(eol);
    writeFileSync(filePath, before);
    const runtime = createTestRuntime();
    await pathSetCommand(
      "oc://workflow.yaml/steps/$last/id",
      "",
      { file: filePath, json: true },
      runtime,
    );
    expect(runtime.exitCode).toBe(0);
    const after = readFileSync(filePath, "utf8");
    expect(parseYaml(after)).toEqual({ steps: [{ id: "" }], other: "untouched" });
    expect(after).toContain("# keep this comment");
    expect(after.endsWith(`other: untouched${eol}`)).toBe(true);
    if (eol === "\r\n") {
      expect(after.replaceAll("\r\n", "")).not.toContain("\n");
    }
  });
});
