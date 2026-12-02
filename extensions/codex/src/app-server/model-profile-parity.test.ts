import { expect, it } from "vitest";
import {
  createThreadRequestAppServerOptions,
  createThreadRequestAttemptParams,
} from "./thread-lifecycle.test-fixtures.js";
import { buildThreadResumeParams, buildThreadStartParams } from "./thread-requests.js";

it.each([
  {
    label: "default OpenClaw base",
    config: undefined,
    file: undefined,
    hasOpenClawBase: true,
    developer: /^<thread_policy>\nFixture developer instructions\.\n<\/thread_policy>$/,
  },
  {
    label: "authored native model instructions file",
    config: { model_instructions_file: "/fixture/model-instructions.md" },
    file: "/fixture/model-instructions.md",
    hasOpenClawBase: false,
    developer:
      /^<thread_policy>\n[\s\S]*## Codex Runtime[\s\S]*Fixture developer instructions\.\n<\/thread_policy>$/,
  },
])("prepares Codex start and saved-model resume with $label", async (row) => {
  const params = createThreadRequestAttemptParams({ provider: "codex" });
  const options = {
    appServer: createThreadRequestAppServerOptions(),
    preserveNativeCollaboration: true,
    developerInstructions: "Fixture developer instructions.",
    config: row.config,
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
    expect(request.baseInstructions !== undefined).toBe(row.hasOpenClawBase);
    expect(Boolean(request.baseInstructions?.includes("## Codex Runtime"))).toBe(
      row.hasOpenClawBase,
    );
    expect(request.config?.model_instructions_file).toBe(row.file);
    expect(request.developerInstructions).toMatch(row.developer);
  }
});
