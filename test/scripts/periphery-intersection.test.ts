import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { compileFunction } from "node:vm";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import {
  buildSummary,
  filterIgnoredFindings,
  formatAnnotation,
  intersectFindings,
  validateFindings,
} from "../../scripts/periphery-intersection.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const WORKFLOW_PATH = ".github/workflows/macos-periphery.yml";
const FINDING_SOURCE = "../shared/OpenClawKit/Sources/OpenClawKit/Example.swift";
const SOURCE_FILE = "apps/shared/OpenClawKit/Sources/OpenClawKit/Example.swift";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type WorkflowStep = {
  id?: string;
  name?: string;
  env?: Record<string, string>;
  uses?: string;
  with?: { name?: string; script?: string; "artifact-ids"?: string };
};

type WorkflowJob = { needs?: string[]; outputs?: Record<string, string>; steps?: WorkflowStep[] };
type Workflow = { jobs?: Record<string, WorkflowJob> };
const workflow = parse(readFileSync(WORKFLOW_PATH, "utf8")) as Workflow;

function finding(overrides: Record<string, unknown> = {}) {
  return {
    ids: ["s:11OpenClawKit7ExampleV"],
    kind: "struct",
    location: `${FINDING_SOURCE}:12:8`,
    name: "Example",
    ...overrides,
  };
}

it("sorts findings deterministically", () => {
  const later = finding({
    ids: ["s:11OpenClawKit5LaterV"],
    location: "../shared/OpenClawKit/Sources/OpenClawKit/Later.swift:2:1",
    name: "Later",
  });
  expect(intersectFindings([later, finding()], [finding(), later])).toEqual([finding(), later]);
});

it("honors bare Periphery ignore comments on or above declarations", () => {
  const root = tempDirs.make("openclaw-periphery-intersection-");
  const source = join(root, SOURCE_FILE);
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(
    source,
    [
      "// periphery:ignore - exported package surface",
      "public struct Example {}",
      "",
      'public init(value: String = "value") {} // periphery:ignore - exported initializer',
    ].join("\n"),
  );
  const findings = [2, 4].map((line) => finding({ location: `${FINDING_SOURCE}:${line}:8` }));
  expect(filterIgnoredFindings(findings, root)).toEqual([]);
});

it.each([
  ["iOS", { ids: [] }, "has no usable Swift USR"],
  ["macOS", { location: "Sources/App.swift:1:1" }, "is outside shared OpenClawKit sources"],
] as const)("fails closed for invalid %s findings: %s", (label, overrides, error) => {
  expect(() => validateFindings([finding(overrides)], label)).toThrow(
    `${label} finding 0 ${error}`,
  );
});

it("maps relative scan locations to repository annotations", () => {
  expect(formatAnnotation(finding())).toBe(
    "::error file=apps/shared/OpenClawKit/Sources/OpenClawKit/Example.swift,line=12,col=8,title=Dead shared Swift code::struct Example",
  );
});

it("reports the zero-findings policy in the summary", () => {
  expect(buildSummary([])).toContain("No declarations were reported dead by both");
  expect(buildSummary([finding()])).toContain("Found 1 shared Swift declaration");
});

const steps = (job: string) => workflow.jobs?.[job]?.steps ?? [];
const script = steps("intersect").find((step) => step.id === "producers")?.with?.script;
if (!script) {
  throw new Error("missing producer resolution");
}
const execute = compileFunction(`return (async () => {\n${script}\n})();`, [
  "github",
  "context",
  "core",
  "process",
]);
const producerOutputs = {
  IOS_ARTIFACT_ID: "11",
  IOS_ATTEMPT: "1",
  MACOS_ARTIFACT_ID: "22",
  MACOS_ATTEMPT: "2",
};
const artifact = (platform: string, id: number, attempt: number) => ({
  id,
  name: `shared-periphery-${platform}-123-${attempt}`,
  expired: false,
  workflow_run: { id: 123, head_sha: "current-head" },
});
const reports = [artifact("ios", 11, 1), artifact("macos", 22, 2)];
async function resolve(env = producerOutputs, artifacts = reports, head = "current-head") {
  const actions = {
    getWorkflowRun: async () => ({ data: { head_sha: head } }),
    listWorkflowRunArtifacts: () => {},
    listJobsForWorkflowRun: () => {},
  };
  const outputs: Record<string, string> = {};
  await execute(
    {
      rest: { actions },
      paginate: async (route: unknown, params: unknown) => {
        // The upload receipts are available even if the jobs listing has no producer rows.
        if (route === actions.listJobsForWorkflowRun) {
          return [];
        }
        expect(route).toBe(actions.listWorkflowRunArtifacts);
        expect(params).toMatchObject({ run_id: 123, per_page: 100 });
        return artifacts;
      },
    },
    {
      repo: { owner: "openclaw", repo: "openclaw" },
      runId: 123,
      runAttempt: 2,
      sha: "current-head",
      payload: {},
    },
    {
      setOutput: (key: string, value: string) => {
        outputs[key] = value;
      },
    },
    { env },
  );
  return outputs;
}

it("passes the shared upload outputs from each direct dependency to the ID-only download", () => {
  const intersect = workflow.jobs!.intersect!;
  const verify = steps("intersect").find((step) => step.id === "producers")!;
  for (const platform of ["ios", "macos"]) {
    const job = `${platform}-index`;
    expect(intersect.needs).toContain(job);
    expect(workflow.jobs![job]!.outputs).toMatchObject({
      "shared-artifact-id": "${{ steps.shared-upload.outputs.artifact-id }}",
      "shared-attempt": "${{ github.run_attempt }}",
    });
    expect(steps(job).find((step) => step.id === "shared-upload")?.with?.name).toBe(
      `shared-periphery-${platform}-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    );
    expect(verify.env).toMatchObject({
      [`${platform.toUpperCase()}_ARTIFACT_ID`]: `\${{ needs.${job}.outputs.shared-artifact-id }}`,
      [`${platform.toUpperCase()}_ATTEMPT`]: `\${{ needs.${job}.outputs.shared-attempt }}`,
    });
    const download = steps("intersect").find(
      (step) => step.name === `Download ${platform === "ios" ? "iOS" : "macOS"} consumer report`,
    )!;
    expect(download.with?.["artifact-ids"]).toBe(
      `\${{ steps.producers.outputs.${platform}-artifact-id }}`,
    );
    expect(download.with).not.toHaveProperty("name");
  }
});

it("downloads each producer's actual upload, including one retained across a partial rerun", async () => {
  await expect(resolve()).resolves.toEqual({ "ios-artifact-id": "11", "macos-artifact-id": "22" });
});

it.each([
  ["missing upload", { IOS_ARTIFACT_ID: "", IOS_ATTEMPT: "2" }],
  ["another platform's upload", { IOS_ARTIFACT_ID: "22" }],
  ["another execution's upload", { IOS_ATTEMPT: "2" }],
  ["future attempt", { IOS_ATTEMPT: "3", IOS_ARTIFACT_ID: "33" }],
] as const)("rejects %s without falling back to an old report", async (_label, outputs) => {
  await expect(
    resolve({ ...producerOutputs, ...outputs }, [...reports, artifact("ios", 33, 3)]),
  ).rejects.toThrow("artifact");
});

it.each([
  ["duplicate name", () => [...reports, artifact("ios", 44, 1)]],
  ["duplicate ID", () => [...reports, artifact("ios", 11, 2)]],
  [
    "wrong run",
    () => reports.map((item) => ({ ...item, workflow_run: { ...item.workflow_run, id: 999 } })),
  ],
  [
    "wrong head",
    () =>
      reports.map((item) => ({
        ...item,
        workflow_run: { ...item.workflow_run, head_sha: "old-head" },
      })),
  ],
  ["expired", () => reports.map((item) => ({ ...item, expired: true }))],
] as const)("rejects %s artifact identity", async (_label, artifacts) => {
  await expect(resolve(producerOutputs, artifacts())).rejects.toThrow("artifact");
});

it("rejects another run head before selecting reports", async () => {
  await expect(resolve(producerOutputs, reports, "old-head")).rejects.toThrow("producer head");
});
