import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  AUDIENCE_CHILD_KEY,
  AUDIENCE_ROOT_KEY,
  withChildAudience,
} from "../../../plugins/memory-provider-runtime.audience.test-support.js";
import type { MemoryAudience } from "../../../plugins/memory-provider-types.js";
import { buildEmbeddedAgentHookContext } from "./agent-hook-context.js";

const build = (memoryAudience?: MemoryAudience, sessionKey = AUDIENCE_CHILD_KEY) =>
  buildEmbeddedAgentHookContext(
    { runId: "run", sessionId: "session", sessionKey, workspaceDir: "/w", memoryAudience },
    "main",
    undefined,
  );

it("pairs the embedded hook audience with its currency check", async () => {
  await withChildAudience(true, async ({ audience, root, write }) => {
    const context = build(audience);
    expect(context.memoryAudience).toBe(audience);
    expect(() => context.assertMemoryAudienceCurrent?.()).not.toThrow();

    write(AUDIENCE_ROOT_KEY, { ...root, lifecycleRevision: randomUUID(), updatedAt: 2 });
    expect(() => context.assertMemoryAudienceCurrent?.()).toThrow(
      "memory audience is no longer current",
    );
    expect(() => build(audience, AUDIENCE_ROOT_KEY)).toThrow(
      "memory audience is bound to a different session",
    );
  });
});

it("omits the audience fields when the embedded run has none", () => {
  const context = build();
  expect(context).not.toHaveProperty("memoryAudience");
  expect(context).not.toHaveProperty("assertMemoryAudienceCurrent");
});

it("reports the deprecated turnTainted field as false for released plugins", () => {
  expect(build().turnTainted).toBe(false);
});

it("keeps cancelled hook settlement read-only without consulting retired authority", () => {
  const controller = new AbortController();
  const run = {
    runId: "run",
    sessionId: "session",
    workspaceDir: "/w",
    permissionMode: "full" as const,
    abortSignal: controller.signal,
  };
  expect(buildEmbeddedAgentHookContext(run, "main", undefined).readOnly).toBe(false);
  controller.abort();
  const retired = {
    ...run,
    get admittedRunContext(): never {
      throw new Error("retired operator authority");
    },
  };
  expect(buildEmbeddedAgentHookContext(retired, "main", undefined).readOnly).toBe(true);
});
