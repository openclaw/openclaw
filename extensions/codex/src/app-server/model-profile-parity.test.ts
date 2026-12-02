import { expect, it } from "vitest";
import {
  createThreadRequestAppServerOptions,
  createThreadRequestAttemptParams,
} from "./thread-lifecycle.test-fixtures.js";
import { buildThreadResumeParams, buildThreadStartParams } from "./thread-requests.js";

it.each([undefined, "/fixture/model-instructions.md"])(
  "prepares Codex start and saved-model resume with instructions file %s",
  async (modelInstructionsFile) => {
    const params = createThreadRequestAttemptParams({ provider: "codex" });
    const options = {
      appServer: createThreadRequestAppServerOptions(),
      preserveNativeCollaboration: true,
      developerInstructions: "Fixture developer instructions.",
      config:
        modelInstructionsFile === undefined
          ? undefined
          : { model_instructions_file: modelInstructionsFile },
    };
    const start = await buildThreadStartParams(params, {
      ...options,
      cwd: "/fixture",
      dynamicTools: [],
    });
    const resume = await buildThreadResumeParams(params, {
      ...options,
      threadId: "fixture-thread",
      preserveNativeModel: true,
    });

    expect(start).toMatchObject({ model: "gpt-5.4", personality: "none" });
    expect(resume).toMatchObject({ threadId: "fixture-thread", personality: "none" });
    expect(resume).not.toHaveProperty("model");
    for (const request of [start, resume]) {
      if (modelInstructionsFile === undefined) {
        expect(request.baseInstructions).toContain("## Codex Runtime");
        expect(request.developerInstructions).toBe(
          "<thread_policy>\nFixture developer instructions.\n</thread_policy>",
        );
      } else {
        expect(request).not.toHaveProperty("baseInstructions");
        expect(request.config?.model_instructions_file).toBe(modelInstructionsFile);
        expect(request.developerInstructions).toMatch(
          /^<thread_policy>\n[\s\S]*## Codex Runtime[\s\S]*Fixture developer instructions\.\n<\/thread_policy>$/,
        );
      }
    }
  },
);
