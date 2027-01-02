import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateRuntimeEligibility } from "../../src/shared/config-eval.js";
import { collectBundledSandboxSkills } from "../../src/skills/loading/bundled-sandbox-runtime.js";
import {
  parseSkillFrontmatter,
  resolveSkillManifestMetadata,
} from "../../src/skills/loading/frontmatter.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createScriptTestHarness } from "./test-helpers.js";

const node = resolveTestNodeExecPath();
const helper = path.resolve("skills/model-usage/scripts/model_usage.mjs");
const { createTempDir } = createScriptTestHarness();
const suiteDirs = useAutoCleanupTempDirTracker(afterAll);
let reader: string;
beforeAll(() => {
  const build = suiteDirs.make("usage-reader-build-");
  const entry = "scripts/prepare-skill-helpers.mjs";
  fs.mkdirSync(path.join(build, "scripts"));
  fs.copyFileSync(entry, path.join(build, entry));
  fs.symlinkSync(path.resolve("node_modules"), path.join(build, "node_modules"), "junction");
  const generate = (...args: string[]) =>
    execFileSync(node, [entry, ...args], { cwd: build, timeout: 30_000, stdio: "pipe" });
  fs.cpSync(path.resolve("skills/model-usage"), path.join(build, "skills/model-usage"), {
    recursive: true,
  });
  generate();
  reader = path.join(build, "skills/model-usage/scripts/json-reader.mjs");
  expect(fs.readFileSync(reader, "utf8")).toContain("Copyright (c) Microsoft");
  const savedPythonEntry = path.join(path.dirname(reader), "model_usage.py");
  const original = fs.readFileSync("skills/model-usage/scripts/model_usage.py");
  expect(fs.readFileSync(savedPythonEntry)).toEqual(original);
  generate("--check");
  fs.unlinkSync(reader);
  expect(() => generate("--check")).toThrow(/json-reader\.mjs is missing/u);
  generate();
  expect(fs.readFileSync(savedPythonEntry)).toEqual(original);
});

function run(args: string[], input = "", cwd = createTempDir("openclaw-model-usage-")) {
  return spawnSync(node, [helper, ...args], {
    cwd,
    encoding: "utf8",
    input,
    env: { ...process.env, PATH: cwd },
  });
}
const report = {
  provider: "claude",
  daily: [
    { date: "2026-04-01", modelBreakdowns: [{ modelName: "older", cost: 8 }] },
    {
      date: "2026-04-02",
      modelBreakdowns: [
        { modelName: "café", cost: " 2.50 " },
        { modelName: "tie", cost: 2.5 },
        { modelName: "ignored", cost: true },
      ],
    },
    { date: "2026-04-03", modelsUsed: ["older", "café"] },
  ],
};

describe("bundled model-usage helper", () => {
  const python = process.env.PYTHON;
  const imported = JSON.stringify({
    provider: "claude",
    projects: [{ name: "東京支店" }],
    daily: [
      { date: "2026-11-20", modelBreakdowns: [{ modelName: "claude-sonnet-4-6", cost: 1.25 }] },
    ],
  });
  const stdinArgs = ["--provider", "claude", "--input", "-", "--mode", "all", "--format", "json"];
  const importedModels = [{ model: "claude-sonnet-4-6", totalCostUSD: 1.25 }];
  for (const [encoding, input] of [
    ["UTF-8", imported],
    ["UTF-8 with BOM", "\uFEFF" + imported],
  ] as const) {
    it(`reads ${encoding} from a pipe without external commands`, () => {
      const result = run(stdinArgs, input);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).models).toEqual(importedModels);
    });
    it.runIf(python && path.isAbsolute(python))(
      `reads ${encoding} in saved Python jobs with cp1252 standard streams`,
      () => {
        const cwd = createTempDir("saved utf8 report ");
        const script = path.join(path.dirname(reader), "model_usage.py");
        const result = spawnSync(python!, ["-B", "-S", script, ...stdinArgs], {
          cwd,
          env: { ...process.env, PATH: cwd, PYTHONIOENCODING: "cp1252" },
          encoding: "utf8",
          input,
          timeout: 5000,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout).models).toEqual(importedModels);
      },
    );
  }
  it.runIf(python && path.isAbsolute(python))(
    "runs a saved Python report without JavaScript on PATH",
    () => {
      const cwd = createTempDir("saved report ");
      const script = path.join(cwd, "model_usage.py");
      fs.copyFileSync(path.join(path.dirname(reader), "model_usage.py"), script);
      const file = path.join(cwd, "saved cost.json");
      const saved = JSON.stringify([report]);
      fs.writeFileSync(file, saved);
      const read = (args: string[], input = "") =>
        spawnSync(python!, ["-I", "-B", "-X", "utf8", script, ...args], {
          cwd,
          env: { ...process.env, PATH: cwd },
          encoding: "utf8",
          input,
        });
      const args = ["--provider", "claude", "--input", file, "--format", "json"];
      const current = read(args);
      expect(current.status, current.stderr).toBe(0);
      expect(JSON.parse(current.stdout)).toEqual(JSON.parse(run(args).stdout));
      expect(fs.readFileSync(file, "utf8")).toBe(saved);
      const all = read(
        ["--input", "-", "--mode", "all"],
        JSON.stringify({
          daily: [
            {
              modelBreakdowns: [
                { modelName: "tiny", cost: 0.000021234 },
                { modelName: "refund", cost: -0.004987 },
              ],
            },
          ],
        }),
      );
      expect(all.status, all.stderr).toBe(0);
      expect(all.stdout.trim().split(/\r?\n/u)).toEqual([
        "Provider: codex",
        "Models:",
        "- tiny: $0.0000212",
        "- refund: $-0.00499",
      ]);
      for (const [input, status] of [
        ["{", 1],
        ["{}", 2],
      ] as const) {
        const result = read(["--input", "-"], input);
        expect(result.status).toBe(status);
        expect(result.stdout).toBe("");
        expect(result.stderr.trim()).not.toBe("");
      }
    },
  );
  it.each([
    { bins: ["codexbar", "node"], eligible: true },
    { bins: ["codexbar", "bun"], eligible: true },
    { bins: ["codexbar"], eligible: true },
    { bins: ["node", "bun"], eligible: false },
  ])(
    "retains CodexBar eligibility across runtime installations for $bins",
    ({ bins, eligible }) => {
      const available = new Set(bins);
      const frontmatter = parseSkillFrontmatter(
        fs.readFileSync("skills/model-usage/SKILL.md", "utf8"),
      );
      const metadata = resolveSkillManifestMetadata(frontmatter);
      expect(metadata).toBeDefined();
      expect(metadata?.sandboxRuntime).toBe("node");
      expect(
        evaluateRuntimeEligibility({
          ...metadata,
          platform: "darwin",
          hasBin: (bin) => available.has(bin),
          hasEnv: () => false,
          isConfigPathTruthy: () => false,
        }),
      ).toBe(eligible);
    },
  );
  it("includes the bundled helper in the packaged sandbox runtime manifest", async () => {
    const packageRoot = createTempDir("model-usage-package-");
    fs.cpSync("skills/model-usage", path.join(packageRoot, "skills", "model-usage"), {
      recursive: true,
    });
    expect((await collectBundledSandboxSkills(packageRoot)).skills).toEqual({
      "skills/model-usage": {
        name: "model-usage",
        revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    });
  });
  it.each([
    ["26.0.0", true],
    ["26.15.0", true],
    ["26.15.1", false],
    ["26.16.0", false],
    ["27.0.0-alpha.0.3.0", true],
    ["27.0.0-alpha.0.4.0", false],
    ["27.0.0", false],
    ["24.24.0", false],
  ] as const)(
    "reads an existing report from a detached install on Node %s",
    (version, needsReader) => {
      const cwd = createTempDir("model-usage-runtime-");
      const scripts = path.join(cwd, "Model Usage", "scripts");
      fs.mkdirSync(scripts, { recursive: true });
      const cli = path.join(scripts, "model_usage.mjs");
      fs.copyFileSync(helper, cli);
      if (needsReader) {
        fs.copyFileSync(reader, path.join(scripts, "json-reader.mjs"));
      }
      const preload = path.join(cwd, "version.cjs");
      fs.writeFileSync(
        preload,
        'Object.defineProperty(process.versions, "node", { value: "' +
          version +
          '" });\n' +
          (needsReader ? 'JSON.parse = () => { throw Error("native JSON reader used"); };' : ""),
      );
      const saved = JSON.stringify([report]);
      const input = path.join(cwd, "saved usage.json");
      fs.writeFileSync(input, saved);
      const read = (file: string, stdin = "") =>
        spawnSync(
          node,
          ["--require", preload, cli, "--provider", "claude", "--input", file, "--format", "json"],
          {
            cwd,
            env: { ...process.env, PATH: cwd },
            encoding: "utf8",
            input: stdin,
          },
        );
      for (const result of [read(input), read("-", "\uFEFF" + saved.replace("true", "NaN"))]) {
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ model: "café", totalCostUSD: 2.5 });
      }
      expect(fs.readFileSync(input, "utf8")).toBe(saved);
      for (const invalid of ["/*comment*/" + saved, saved.slice(0, -1) + ",]"]) {
        const result = read("-", invalid);
        expect(result.status).toBe(1);
        expect(result.stderr).not.toContain("native JSON reader used");
        expect(result.stdout).toBe("");
      }
    },
  );
  it("reviews a BOM-prefixed UTF-8 upload outside the source checkout with no external commands", () => {
    const result = run(
      ["--provider", "claude", "--input", "-", "--format", "json", "--pretty"],
      "\uFEFF" + JSON.stringify([report]),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      provider: "claude",
      mode: "current",
      model: "café",
      latestModelDate: "2026-04-03",
      totalCostUSD: 2.5,
      latestDayCostUSD: 2.5,
      latestDayCostDate: "2026-04-02",
      dailyRowCount: 3,
    });
    expect(result.stdout).toContain('\n  "dailyRowCount": 3');
  });
  it("retains valid costs and quoted names in exports containing bare non-finite numbers", () => {
    const input = String.raw`{"daily":[{"modelBreakdowns":[{"modelName":"NaN \"Infinity\"","cost":1.5},{"modelName":"x","cost":NaN},{"modelName":"y","cost":-Infinity},{"modelName":"z","cost":Infinity}]}]}`;
    const result = run(["--input", "-", "--mode", "all", "--format", "json"], input);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).models).toEqual([
      { model: 'NaN "Infinity"', totalCostUSD: 1.5 },
    ]);
  });
  it("renders finite costs in descending order with stable ties from a file", () => {
    const root = createTempDir("openclaw-cost-input-");
    const file = path.join(root, "input with spaces.json");
    fs.writeFileSync(file, JSON.stringify(report));
    const result = run(["--provider", "claude", "--input", file, "--mode", "all"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(
      "Provider: claude\nModels:\n- older: $8.00\n- café: $2.50\n- tie: $2.50",
    );
  });
  it.each([
    ["--prov", "claude", "--inp", "-", "--mode", "all", "--form", "json", "--pre"],
    ["--prov=claude", "--inp=-", "--mode=all", "--form=json", "--pre"],
  ])("accepts unambiguous long-option abbreviations: %j", (...args) => {
    const result = run(args, JSON.stringify(report));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      provider: "claude",
      mode: "all",
      models: [
        { model: "older", totalCostUSD: 8 },
        { model: "café", totalCostUSD: 2.5 },
        { model: "tie", totalCostUSD: 2.5 },
      ],
    });
    expect(result.stdout).toContain('\n  "mode": "all"');
  });
  it("preserves an option-looking explicit model value", () => {
    const result = run(
      ["--prov=claude", "--inp=-", "--model=--prov", "--form=json"],
      JSON.stringify(report),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).model).toBe("--prov");
  });
  it("uses the last of repeated valid options", () => {
    const result = run(
      [
        "--provider=codex",
        "--prov",
        "claude",
        "--mode=current",
        "--mode=all",
        "--input=-",
        "--format=json",
      ],
      JSON.stringify(report),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ provider: "claude", mode: "all" });
  });
  it.each(["-1", "-.5", "-١", "--with space"])(
    "accepts the detached argparse value %s for a file and model",
    (value) => {
      const root = createTempDir("openclaw-cost-argument-");
      fs.writeFileSync(path.join(root, value), JSON.stringify(report));
      const result = run(
        ["--prov", "claude", "--inp", value, "--model", value, "--format", "json"],
        "",
        root,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).model).toBe(value);
    },
  );
  it("rejects an imported file with an invalid UTF-8 model name", () => {
    const root = createTempDir("openclaw-cost-encoding-");
    const file = path.join(root, "export.json");
    fs.writeFileSync(
      file,
      Buffer.concat([
        Buffer.from('{"daily":[{"modelBreakdowns":[{"modelName":"'),
        Buffer.from([0xff]),
        Buffer.from('","cost":1}]}]}'),
      ]),
    );
    const result = run(["--input", file, "--mode", "all"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });
  it("aggregates decimal strings written with different digit alphabets", () => {
    const input = {
      daily: [
        {
          modelBreakdowns: [
            { modelName: "chosen", cost: "\u0085١.٢٥\u0085" },
            { modelName: "ignored", cost: "\uFEFF10" },
            { modelName: "chosen", cost: "𝟙.𝟚𝟝" },
            { modelName: "chosen", cost: "३e-१" },
            { modelName: "ignored", cost: "①" },
          ],
        },
      ],
    };
    const result = run(
      ["--input", "-", "--mode", "all", "--format", "json"],
      JSON.stringify(input),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).models).toEqual([{ model: "chosen", totalCostUSD: 2.8 }]);
  });
  it("chooses the first highest model in the last matching row and preserves unusable latest cost", () => {
    const data = {
      daily: [
        { date: "2026-04-02", modelBreakdowns: [{ modelName: "ignored", cost: "Infinity" }] },
        {
          date: "2026-04-02",
          modelBreakdowns: [
            { modelName: "chosen", cost: "4e0" },
            { modelName: "other", cost: 4 },
          ],
        },
        { date: "2026-04-03", modelBreakdowns: [{ modelName: "chosen", cost: null }] },
      ],
    };
    const result = run(["--input", "-", "--format", "json"], JSON.stringify(data));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      model: "chosen",
      latestModelDate: "2026-04-02",
      latestDayCostUSD: null,
      latestDayCostDate: "2026-04-03",
      totalCostUSD: 4,
    });
  });
  it("accepts space-padded single-digit days when filtering an imported report", () => {
    const result = run(
      ["--days=1", "--input=-", "--mode=all", "--format=json"],
      JSON.stringify({
        daily: [
          { date: "2099-01- 2", modelBreakdowns: [{ modelName: "chosen", cost: "1.75" }] },
          { date: "2099-01- 22", modelBreakdowns: [{ modelName: "ignored", cost: 10 }] },
        ],
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).models).toEqual([{ model: "chosen", totalCostUSD: 1.75 }]);
  });
  it("applies the local calendar day limit and allows an explicitly named model", () => {
    const today = new Date();
    const day = [
      today.getFullYear(),
      String(today.getMonth() + 1).padStart(2, "0"),
      String(today.getDate()).padStart(2, "0"),
    ].join("-");
    const result = run(
      ["--days", "1", "--model", "chosen", "--input", "-", "--format", "json"],
      JSON.stringify({
        daily: [
          { date: day, modelBreakdowns: [{ modelName: "chosen", cost: "1.25" }] },
          { date: "2000-01-01" },
          { date: "2099-02-31" },
        ],
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      dailyRowCount: 1,
      model: "chosen",
      latestModelDate: null,
      latestDayCostDate: day,
      totalCostUSD: 1.25,
    });
  });
  it.skipIf(process.platform === "win32")(
    "passes the provider and requested day count to CodexBar",
    () => {
      const cwd = createTempDir("openclaw-codexbar-");
      const date = new Date();
      const day = [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0"),
      ].join("-");
      const payload = [{ provider: "claude", daily: [{ date: day, modelsUsed: ["local"] }] }];
      fs.writeFileSync(
        path.join(cwd, "codexbar"),
        `#!/bin/sh\nprintf '%s\\n' "$@" > args.txt\nprintf '%s\\n' '${JSON.stringify(payload)}'\n`,
        { mode: 0o755 },
      );
      const result = run(["--prov", "claude", "--d", " +०_१ ", "--form", "json"], "", cwd);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).model).toBe("local");
      expect(fs.readFileSync(path.join(cwd, "args.txt"), "utf8").trim().split("\n")).toEqual([
        "cost",
        "--format",
        "json",
        "--provider",
        "claude",
        "--days",
        "1",
      ]);
    },
  );
  it.skipIf(process.platform === "win32").each([
    { name: "invalid UTF-8", bytes: "\\0377", status: 1 },
    { name: "a valid replacement character", bytes: "\\0357\\0277\\0275", status: 0 },
  ])("decodes live CodexBar output containing $name", ({ bytes, status }) => {
    const cwd = createTempDir("openclaw-codexbar-encoding-");
    fs.writeFileSync(
      path.join(cwd, "codexbar"),
      `#!/bin/sh\nprintf '%b' '[{"provider":"codex","daily":[{"modelBreakdowns":[{"modelName":"${bytes}","cost":1}]}]}]'\n`,
      { mode: 0o755 },
    );
    const result = run(["--mode", "all", "--format", "json"], "", cwd);
    expect(result.status, result.stderr).toBe(status);
    if (status === 0) {
      expect(JSON.parse(result.stdout).models).toEqual([{ model: "\uFFFD", totalCostUSD: 1 }]);
    } else {
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("encoded data");
    }
  });
  it.skipIf(process.platform === "win32")("identifies malformed live CodexBar JSON", () => {
    const cwd = createTempDir("openclaw-codexbar-json-");
    fs.writeFileSync(path.join(cwd, "codexbar"), "#!/bin/sh\nprintf '['\n", { mode: 0o755 });
    const result = run([], "", cwd);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Failed to parse CodexBar JSON output:");
  });
  it("rounds binary costs to cents while keeping small nonzero amounts visible", () => {
    const result = run(
      ["--input", "-", "--mode", "all"],
      JSON.stringify({
        daily: [
          {
            modelBreakdowns: [
              { modelName: "grouped", cost: 1234.56 },
              { modelName: "below", cost: 2.675 },
              { modelName: "even", cost: 0.125 },
              { modelName: "cent", cost: 0.01 },
              { modelName: "boundary", cost: 0.005 },
              { modelName: "small", cost: 0.004987 },
              { modelName: "tie", cost: 0.001005 },
              { modelName: "tiny", cost: 0.000021234 },
              { modelName: "zero", cost: 0 },
              { modelName: "refund", cost: -0.000021234 },
            ],
          },
        ],
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "Provider: codex",
      "Models:",
      "- grouped: $1,234.56",
      "- below: $2.67",
      "- even: $0.12",
      "- cent: $0.01",
      "- boundary: $0.01",
      "- small: $0.00499",
      "- tie: $0.00101",
      "- tiny: $0.0000212",
      "- zero: $0.00",
      "- refund: $-0.0000212",
    ]);
  });
  it("keeps a subcent total and distinguishes an unknown latest charge from zero", () => {
    const result = run(
      ["--input", "-", "--model", "demo"],
      JSON.stringify({
        daily: [
          { date: "2026-04-01", modelBreakdowns: [{ modelName: "demo", cost: "2.1234e-5" }] },
          { date: "2026-04-02", modelBreakdowns: [{ modelName: "demo", cost: null }] },
        ],
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Total cost (rows): $0.0000212\nLatest day cost: — (2026-04-02)",
    );
  });
  it.each([
    [["--input", "-"], '{"provider":"claude"}', 1, "Provider 'codex' not found"],
    [["--input", "-"], "{", 1, ""],
    [["--input", "-"], '{"daily":[NaN0]}', 1, ""],
    [["--input", "-"], "{}", 2, "No model data"],
    [
      ["--input", "-", "--mode", "all"],
      '{"daily":[{"modelBreakdowns":[{"modelName":"x","cost":false}]}]}',
      2,
      "No model breakdowns",
    ],
    [["--input", "-", "--days", "0"], "{}", 2, "--days"],
    [["--input", "-", "--days", "1__0"], "{}", 2, "--days"],
    [["--input", "-", "--days", "1_"], "{}", 2, "--days"],
    [["--input=-", "--prov=typo", "--provider", "codex"], "{}", 2, "--provider"],
    [["--input=-", "--mode", "bad", "--mode=all"], "{}", 2, "--mode"],
    [["--input=-", "--format=bad", "--format=text"], "{}", 2, "--format"],
    [["--input=-", "--days=0", "--days=7"], "{}", 2, "--days"],
    [["--mo", "all"], "{}", 2, "ambiguous"],
    [["--pr"], "{}", 2, "ambiguous"],
    [["--model", "--mode", "all"], "{}", 2, ""],
    [["--model", "--input=with space"], "{}", 2, ""],
    [["--model", "-h with space"], "{}", 2, ""],
    [["--", "--inp", "-"], "{}", 2, ""],
    [[], "", 1, "codexbar not found on PATH"],
  ] as const)("preserves diagnostics for %j and input %s", (args, input, code, message) => {
    const result = run([...args], input);
    expect(result.status).toBe(code);
    expect(result.stderr.trim()).not.toBe("");
    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe("");
  });
});
