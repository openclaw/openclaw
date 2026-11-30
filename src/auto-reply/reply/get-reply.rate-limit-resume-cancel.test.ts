import { expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withFullRuntimeReplyConfig } from "./get-reply-fast-path.js";
import { getReplyFromConfig } from "./get-reply.js";
import { finalizeInboundContext } from "./inbound-context.js";

// mock-isolation: Cancellation storage belongs to the Gateway runtime; this file proves only which
// inputs reach it.
const cancelMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./agent-runner-rate-limit-resume.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-rate-limit-resume.js")>()),
  cancelRateLimitResumeForUserTurn: cancelMock,
}));

// Provider execution is external I/O; the cancellation decision happens before it.
vi.mock("../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent.js")>()),
  runEmbeddedAgent: vi.fn(async () => ({
    payloads: [{ text: "Synthetic provider result" }],
    meta: { durationMs: 1 },
  })),
}));

async function replyWithProvenance(provenance: InputProvenance | undefined, label: string) {
  const state = await createOpenClawTestState({
    label,
    env: { OPENCLAW_TEST_FAST: "0" },
  });
  onTestFinished(async () => {
    await state.cleanup();
    clearRuntimeConfigSnapshot();
    vi.clearAllMocks();
  });
  const cfg = withFullRuntimeReplyConfig({
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        skipBootstrap: true,
        model: { primary: "mock-openai/gpt-4o" },
        models: { "mock-openai/gpt-4o": { agentRuntime: { id: "openclaw" } } },
      },
    },
    plugins: { enabled: false },
  });
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  cancelMock.mockClear();
  await getReplyFromConfig(
    finalizeInboundContext({
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SessionKey: `agent:main:dashboard:${label}`,
      Body: "continue",
      ...(provenance ? { InputProvenance: provenance } : {}),
    }),
    {},
    cfg,
  );
}

it("retires the pending automatic resume for a person's message", async () => {
  await replyWithProvenance({ kind: "external_user" }, "resume-cancel-user");
  expect(cancelMock).toHaveBeenCalledTimes(1);
  expect(cancelMock).toHaveBeenCalledWith(
    expect.objectContaining({ sessionKey: "agent:main:dashboard:resume-cancel-user" }),
  );
});

it("retires the pending automatic resume when no provenance is recorded", async () => {
  await replyWithProvenance(undefined, "resume-cancel-none");
  expect(cancelMock).toHaveBeenCalledTimes(1);
});

it.each([
  ["internal_system", { kind: "internal_system" }],
  ["inter_session", { kind: "inter_session" }],
] as const)("keeps the pending automatic resume for %s input", async (kind, provenance) => {
  await replyWithProvenance(provenance, `resume-keep-${kind}`);
  expect(cancelMock).not.toHaveBeenCalled();
});
