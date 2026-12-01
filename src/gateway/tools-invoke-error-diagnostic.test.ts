import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { attachCallerErrorDiagnostic, attachErrorDiagnostic } from "../infra/error-diagnostics.js";
import { handleToolsInvokeHttpRequest } from "./tools-invoke-http.js";
import {
  createToolsInvokeHttpTestServer,
  withToolsInvokeTestState,
} from "./tools-invoke-http.test-support.js";

type FixtureTool = Pick<AnyAgentTool, "name" | "parameters"> &
  Partial<Pick<AnyAgentTool, "label" | "description">> & {
    execute: (...args: Parameters<AnyAgentTool["execute"]>) => Promise<unknown>;
  };
const runtime = vi.hoisted(() => {
  const execute = vi.fn(async () => ({ ok: true }));
  return {
    cfg: {} as OpenClawConfig,
    authorize: vi.fn(),
    beforeHook: vi.fn(async ({ params }: { params: Record<string, unknown> }) => ({
      blocked: false as const,
      params,
    })),
    createTools: vi.fn<() => Promise<FixtureTool[]>>(async () =>
      ["session_status"].map((name) => ({
        name,
        parameters: { type: "object", properties: {} },
        execute,
      })),
    ),
    execute,
  };
});

vi.mock("../config/config.js", () => ({ getRuntimeConfig: () => runtime.cfg }));
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => runtime.cfg }));
vi.mock("./auth.js", () => ({ authorizeHttpGatewayConnect: runtime.authorize }));
// mock-isolation: Keep the tool registry inert; these cases only exercise the failure envelope.
vi.mock("../agents/openclaw-tools.js", () => ({ createOpenClawToolsAsync: runtime.createTools }));
vi.mock("../agents/agent-tools.before-tool-call.js", () => ({
  runBeforeToolCallHook: runtime.beforeHook,
}));

let sharedPort = 0;
const server = createToolsInvokeHttpTestServer({ handleToolsInvoke: handleToolsInvokeHttpRequest });

beforeAll(async () => {
  sharedPort = await server.listen();
});

afterAll(() => server.close());
afterEach(() => memorySessionActorOwners.reset());

beforeEach(() => {
  vi.clearAllMocks();
  server.resetContext();
  runtime.cfg = { agents: { entries: { main: {} } } };
  runtime.authorize.mockResolvedValue({ ok: true, method: "token" });
});

const postToolsInvoke = async (body: Record<string, unknown>, scopes = "operator.write") =>
  await fetch(`http://127.0.0.1:${sharedPort}/tools/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-openclaw-scopes": scopes },
    body: JSON.stringify(body),
  });

it("surfaces a diagnostic the failing owner opted into the caller-visible channel", async () => {
  await withToolsInvokeTestState({ label: "tool-error-diagnostic" }, async () => {
    runtime.execute.mockRejectedValueOnce(
      attachCallerErrorDiagnostic(
        new Error("bridge halted before completion"),
        "decision.evaluate rejected the decision: transport",
      ),
    );

    const response = await postToolsInvoke({ name: "session_status", sessionKey: "main" });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        type: "tool_error",
        message: "tool execution failed\ndecision.evaluate rejected the decision: transport",
      },
    });
  });
});

it("does not forward a display-only diagnostic to the caller", async () => {
  await withToolsInvokeTestState({ label: "tool-error-display-only" }, async () => {
    // A stack trace another core owner attached for a terminal log must stay out of the response.
    runtime.execute.mockRejectedValueOnce(
      attachErrorDiagnostic(
        new Error("worker failed"),
        "Error: worker failed\n    at placement-turn-authority.ts:209:7",
      ),
    );

    const response = await postToolsInvoke({ name: "session_status", sessionKey: "main" });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: { type: "tool_error", message: "tool execution failed" },
    });
  });
});

it("keeps the generic message for a failure without a diagnostic", async () => {
  await withToolsInvokeTestState({ label: "tool-error-generic" }, async () => {
    runtime.execute.mockRejectedValueOnce(new Error("internal detail that must not leak"));

    const response = await postToolsInvoke({ name: "session_status", sessionKey: "main" });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: { type: "tool_error", message: "tool execution failed" },
    });
  });
});
