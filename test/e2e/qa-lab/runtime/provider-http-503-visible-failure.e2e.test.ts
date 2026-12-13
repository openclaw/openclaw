import { writeSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { runQaSuite } from "../../../../extensions/qa-lab/api.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";

const scenarioId = "provider-http-503-visible-failure";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const capture = z.object({
  role: z.enum(["member", "owner"]),
  room: z.literal("qa-provider-http-503"),
  sourceId: z.string().min(1),
  noticeId: z.string().min(1),
  text: z.string().min(1),
  retryAt: z.string().min(1),
  postTool503At: z.number().int().positive(),
  notices: z.literal(1),
  plannedReads: z.literal(1),
  postTool503: z.number().int().positive(),
});

it("delivers a shared-room HTTP 503 once, with guidance only for the Gateway owner", async () => {
  const repoRoot = process.cwd();
  const artifactRoot = path.join(repoRoot, ".artifacts", "qa-e2e");
  await fs.mkdir(artifactRoot, { recursive: true });
  const suite = await runQaSuite({
    repoRoot,
    outputDir: tempDirs.make("provider-http-503-", artifactRoot),
    scenarioIds: [scenarioId],
    providerMode: "mock-openai",
    transportId: "qa-channel",
    controlUiEnabled: false,
    concurrency: 1,
  });
  if (suite.executionKind !== "flow") {
    throw new Error("Expected the shipped provider-503 channel flow");
  }
  expect(suite.result.startedScenarioIds).toEqual([scenarioId]);
  expect(suite.result.scenarios).toMatchObject([{ status: "pass" }]);
  const steps = suite.result.scenarios[0]!.steps.filter(
    (step) => step.name === "captures each sender’s classified notice without replaying the tool",
  );
  expect(steps).toMatchObject([{ status: "pass" }]);

  // These are the retained channel sends and provider request counts collected by the YAML,
  // not messages manufactured by this test. The flow also verifies the 503/read call-ID linkage.
  const [member, owner] = z.tuple([capture, capture]).parse(JSON.parse(steps[0]!.details ?? ""));
  expect([member.role, owner.role]).toEqual(["member", "owner"]);
  expect(member.sourceId).not.toBe(owner.sourceId);
  expect(member.noticeId).not.toBe(owner.noticeId);
  const stripWarning = (text: string) => text.replace(/^⚠️?\s*/u, "");
  const cause =
    "This assistant’s AI service is busy. Check the conversation for completed work before trying again after";
  expect(stripWarning(member.text)).toBe(`${cause} ${member.retryAt}.`);
  expect(stripWarning(owner.text)).toBe(
    `${cause} ${owner.retryAt}. The Gateway owner can choose another model under Models in the OpenClaw app.`,
  );
  // E2E normally silences console output. Retain only the two verified, synthetic QA-channel
  // captures in the job log; the runner owns and cleans the temporary state and full report.
  writeSync(1, `${scenarioId}: ${JSON.stringify([member, owner])}\n`);
}, 600_000);
