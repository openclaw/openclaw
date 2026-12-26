import fs from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { holdWorkspacePreparationSnapshot } from "../../agents/workspace-preparation-queue.test-support.js";
import {
  WorkspaceAliasRepointedError,
  WorkspaceVanishedError,
} from "../../agents/workspace-state-identity.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { buildGetReplyCtx, registerGetReplyRuntimeOverrides } from "./get-reply.test-fixtures.js";
import "./get-reply.test-runtime-mocks.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { beforeSettlement, expectCallCounts } from "./reply-contract.test-support.js";

const mocks = vi.hoisted(() => ({
  resolveReplyDirectives: vi.fn(),
  initSessionState: vi.fn(),
}));
registerGetReplyRuntimeOverrides(mocks);
const { getReplyFromConfig } = await import("./get-reply.js");
const { getRuntimeConfig } = await import("../../config/config.js");
const { ensureAgentWorkspace } = await import("../../agents/workspace.js");
const { runPreparedReply } = await import("./get-reply-run.js");
const actualWorkspace = await vi.importActual<typeof import("../../agents/workspace.js")>(
  "../../agents/workspace.js",
);
const aliasError = new WorkspaceAliasRepointedError({
  aliasPath: "/home/user/clawd",
  storedWorkspacePath: "/home/user/clawd-old",
  currentWorkspacePath: "/srv/data/clawd",
});

beforeEach(() => {
  vi.stubEnv("OPENCLAW_ALLOW_SLOW_REPLY_TESTS", "1");
  vi.mocked(getRuntimeConfig).mockReset().mockReturnValue({});
  vi.mocked(ensureAgentWorkspace).mockReset();
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  [aliasError, "openclaw doctor"],
  [
    new WorkspaceVanishedError({ workspaceDir: "/home/user/clawd" }),
    "workspace is missing or appears to have been wiped",
  ],
] as const)("reports %s without exposing workspace paths", async (error, notice) => {
  vi.mocked(ensureAgentWorkspace).mockRejectedValueOnce(error);
  const reply = await getReplyFromConfig(buildGetReplyCtx(), undefined, {});
  expect(reply).toMatchObject({ text: expect.stringContaining(notice) });
  if (error === aliasError) {
    const text = [reply].flat()[0]?.text;
    expect(text).toContain("⚠️");
    expect(text).not.toMatch(/\/home\/user|\/srv\/data|(^|[\s(])\/[A-Za-z0-9_.-]+\//u);
  }
});

it("preserves the reset reason when a waiting reply is canceled during workspace preparation", async () => {
  const controller = new AbortController();
  const reset = createAgentRunDirectAbortError("reset");
  vi.mocked(ensureAgentWorkspace).mockImplementationOnce(async () => {
    controller.abort(reset);
    return { dir: "workspace" };
  });
  await expect(
    getReplyFromConfig(buildGetReplyCtx(), { abortSignal: controller.signal }, {}),
  ).rejects.toBe(reset);
});

it("rejects queued reply preparation after abort without workspace effects", async ({ signal }) => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "0");
  const state = await createOpenClawTestState({
    layout: "state-only",
    prefix: "reply-workspace-authority-",
  });
  const held = holdWorkspacePreparationSnapshot(state.workspaceDir);
  const leader = held.run(() => actualWorkspace.ensureAgentWorkspace({ dir: state.workspaceDir }));
  try {
    await held.ready(leader, signal);
    const queued = createDeferred();
    vi.mocked(ensureAgentWorkspace).mockImplementationOnce((params) => {
      const pending = actualWorkspace.ensureAgentWorkspace(params);
      queued.resolve();
      return pending;
    });
    const controller = new AbortController();
    const reason = new Error("Reply aborted while workspace preparation was queued");
    const options: InternalGetReplyOptions = { abortSignal: controller.signal };
    const preparing = held.run(() =>
      getReplyFromConfig(buildGetReplyCtx(), options, {
        agents: { defaults: { workspace: state.workspaceDir } },
      }),
    );
    await beforeSettlement(
      queued.promise,
      preparing,
      signal,
      "Reply did not queue workspace preparation",
    );
    controller.abort(reason);
    held.release();
    await leader;
    const error = await preparing.catch((caught: unknown) => caught);
    expect(await fs.readdir(state.workspaceDir)).toEqual([]);
    expect(error).toMatchObject({
      name: "AbortError",
      message: "Reply canceled during preprocessing",
      cause: reason,
    });
    expectCallCounts(
      0,
      mocks.initSessionState,
      mocks.resolveReplyDirectives,
      vi.mocked(runPreparedReply),
    );
  } finally {
    await held.dispose();
    await state.cleanup();
  }
});
