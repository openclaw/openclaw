import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { updateRunStepsFromResultStep } from "../../infra/update-run-step.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import { updateResult } from "./update-command-maintenance-fixtures.test-support.js";
import { createPostCorePluginUpdateResult } from "./update-command-plugins-internals.js";
import { runPostActivationInspections } from "./update-command-post-activation-inspections.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const doctorStep = (selectors: string[] | null, cwd = "/synthetic/candidate") => ({
  name: "openclaw doctor",
  command: "doctor --fix",
  cwd,
  durationMs: 0,
  exitCode: 0,
  deferredInspectionCheckIds: selectors,
});

async function inspectFixture(
  label: string,
  script: string,
  selectors: string[],
  result: Partial<UpdateRunResult> = {},
) {
  const root = tempDirs.make(label);
  await fs.mkdir(path.join(root, "dist"));
  await fs.writeFile(path.join(root, "dist/index.js"), script);
  return runPostActivationInspections({
    root,
    gatewayReady: true,
    nodeRunner: process.execPath,
    result: updateResult({
      durationMs: 0,
      steps: [doctorStep(selectors, root)],
      ...result,
    }),
  });
}

it.each(["none", "info", "warning"] as const)(
  "surfaces only real %s findings as advice with explicit selectors",
  async (severity) => {
    const secret = "sk-doctorTargetSecret1234567890";
    const target = `survivor/model token=${secret} ${"x".repeat(200)}`;
    const observed = await inspectFixture(
      "doctor-advisory-retry-",
      `process.stdout.write(JSON.stringify({
      ok: ${severity === "none"}, checksRun: 1,
      findings: ${severity === "none" ? "[]" : `[{ checkId: "core/doctor/hooks-model", severity: ${JSON.stringify(severity)}, message: "Review hooks.", target: ${JSON.stringify(target)} }]`}
    })); process.exitCode = ${severity === "none" ? 0 : 1};`,
      ["core/doctor/hooks-model"],
    );
    expect(observed.status).toBe("ok");
    if (severity !== "none") {
      const retainedTarget = observed.steps.at(-1)?.doctorLintFindings?.[0]?.target;
      expect(retainedTarget).toContain("survivor/model");
      expect(retainedTarget).not.toContain(secret);
      expect(retainedTarget?.length).toBeLessThanOrEqual(160);
    }
    expect(observed.steps.at(-1)?.deferredInspectionCheckIds).toEqual([]);
    if (severity === "warning") {
      expect(observed.steps.at(-1)?.advisory?.message).toContain(
        "openclaw doctor --lint --all --severity-min info",
      );
    } else {
      expect(observed.steps.at(-1)?.warnings).toEqual([]);
      const steps = observed.steps.flatMap(updateRunStepsFromResultStep);
      expect(steps).not.toContainEqual(expect.objectContaining({ status: "failed" }));
      expect(steps).not.toContainEqual(
        expect.objectContaining({ step: expect.stringMatching(/^warning:/) }),
      );
    }
  },
);

it("passes selectors as literal arguments and reports checks the target did not run", async () => {
  const root = tempDirs.make("doctor-unrun-selectors-");
  const argvPath = path.join(root, "argv.json");
  const selector = "target:Missing Check; $(echo unused)";
  const observed = await inspectFixture(
    "doctor-literal-selectors-",
    `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ ok: false, checksRun: 0, findings: [] }));
process.exitCode = 1;
`,
    [selector],
    { mode: "git" },
  );
  expect(JSON.parse(await fs.readFile(argvPath, "utf8"))).toContain(`--only=${selector}`);
  expect(observed.status).toBe("ok");
  expect(observed.steps.at(-1)?.deferredInspectionCheckIds).toBeUndefined();
  expect(observed.steps.at(-1)).toMatchObject({
    exitCode: 1,
    advisory: { message: expect.stringContaining("did not run every deferred inspection") },
  });
});

it("keeps the version change but flags inspections a missing post-swap module left unrun", async () => {
  const observed = await inspectFixture(
    "doctor-missing-module-",
    `process.stderr.write("Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'dist/doctor-health-contributions-old.mjs'\\n");
process.exitCode = 13;
`,
    ["core/doctor/command-owner"],
    {
      after: { version: "2026.10.6" },
      before: { version: "2026.10.5" },
    },
  );
  expect(observed.status).toBe("ok");
  expect(observed.after?.version).toBe("2026.10.6");
  expect(observed.steps.at(-1)?.advisory?.message).toMatch(
    /^Deferred Doctor inspections did not complete after restart \(.*ERR_MODULE_NOT_FOUND.*\)\. Run `openclaw doctor --lint --all --severity-min info`/s,
  );
});

it("does not revive an earlier report when the latest Doctor selectors are unusable", async () => {
  const observed = await runPostActivationInspections({
    root: "/synthetic/candidate",
    gatewayReady: true,
    result: updateResult({
      mode: "git",
      steps: [doctorStep(["core/doctor/command-owner"]), doctorStep([" "])],
    }),
  });
  expect(observed.status).toBe("ok");
  expect(observed.steps.at(-1)).toMatchObject({
    name: "post-activation doctor inspections",
    exitCode: null,
    advisory: {
      kind: "recoverable-maintenance",
      message: expect.stringContaining("did not report usable deferred inspection selectors"),
    },
  });
});

it.each(["doctor", "inline lint"])(
  "skips empty %s inspections regardless of Gateway readiness",
  async (receiptOwner) => {
    const result = updateResult({
      durationMs: 0,
      steps: [doctorStep(receiptOwner === "doctor" ? [] : ["core/doctor/command-owner"])],
    });
    if (receiptOwner === "inline lint") {
      result.postUpdate = {
        plugins: createPostCorePluginUpdateResult({
          status: "ok",
          doctorLint: {
            ...doctorStep([]),
            command: "doctor --lint --all",
          },
        }),
      };
    }
    for (const gatewayReady of [true, false]) {
      await expect(
        runPostActivationInspections({ root: "/synthetic/candidate", gatewayReady, result }),
      ).resolves.toBe(result);
    }
  },
);

it("still warns when deferred checks need an unverified Gateway", async () => {
  const result = updateResult({ steps: [doctorStep(["core/doctor/command-owner"])] });
  const observed = await runPostActivationInspections({
    root: "/synthetic/candidate",
    gatewayReady: false,
    result,
  });
  expect(observed.steps.at(-1)?.advisory?.message).toContain("Gateway readiness was not verified");
});
