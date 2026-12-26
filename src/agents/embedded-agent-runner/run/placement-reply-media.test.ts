import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { preparePlacementReplyMedia } from "./placement-reply-media.js";

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
});
afterEach(async () => {
  await state.cleanup();
});

it("maps reply media in the device workdir through the node sandbox bridge", async () => {
  const bytes = Buffer.from("%PDF-1.4\nDevice report\n%%EOF\n");
  const readFile = vi.fn(async () => bytes);
  const unexpected = (name: string): never => {
    throw new Error(`unexpected ${name}`);
  };
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "node",
      workspaceDir: state.workspaceDir,
      containerWorkdir: "/node/project",
      fsBridge: {
        readFile,
        resolvePath: () => unexpected("resolvePath"),
        writeFile: async () => unexpected("writeFile"),
        mkdirp: async () => unexpected("mkdirp"),
        remove: async () => unexpected("remove"),
        rename: async () => unexpected("rename"),
        stat: async () => null,
      },
    },
  });
  const text = "Report ready.\nMEDIA:/node/project/report.pdf";
  const assistant = buildEmbeddedRunnerAssistant({ content: [{ type: "text", text }] });
  const result = makeEmbeddedRunnerAttempt({
    assistantTexts: [text],
    lastAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
  });

  await preparePlacementReplyMedia({
    attempt: { runId: "device-reply", agentId: "main", sessionId: "device-reply" },
    config: {},
    result,
    sandbox,
    assertCurrent: () => {},
    signal: new AbortController().signal,
  });

  expect(readFile).toHaveBeenCalledWith(
    expect.objectContaining({ filePath: "report.pdf", cwd: state.workspaceDir }),
  );
  const outcome = result.preparedReplyMedia?.[0]?.outcome;
  assert(outcome && "mediaUrl" in outcome);
  expect(fs.readFileSync(outcome.mediaUrl)).toEqual(bytes);
});
