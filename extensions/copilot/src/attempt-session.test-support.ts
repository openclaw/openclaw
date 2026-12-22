import { expectDefined } from "@openclaw/normalization-core";
import type { FakeSdk, FakeSession } from "./attempt.test-support.js";

export function requireSession(sdk: FakeSdk): FakeSession {
  return expectDefined(sdk.sessions[0], "first Copilot SDK session");
}

export function requireCreateSessionConfig(sdk: FakeSdk): Record<string, unknown> {
  return expectDefined(sdk.createSession.mock.calls[0]?.[0], "Copilot createSession config");
}

export function requireResumeSessionConfig(sdk: FakeSdk): Record<string, unknown> {
  return expectDefined(sdk.resumeSession.mock.calls[0]?.[1], "Copilot resumeSession config");
}

export function requireSystemMessage(sdk: FakeSdk) {
  const systemMessage = requireCreateSessionConfig(sdk).systemMessage as { content?: string };
  return expectDefined(systemMessage?.content, "SDK developer instructions");
}

export function requirePermissionHandler(config: Record<string, unknown>) {
  return config.onPermissionRequest as (
    request: { kind: string },
    invocation: { sessionId: string },
  ) => Promise<{ kind: string; feedback?: string }>;
}

export function emitToolResult(session: FakeSession, toolCallId: string, content: string) {
  session.emit("tool.execution_complete", { result: { content }, success: true, toolCallId });
}

export function emitToolRequest(
  session: FakeSession,
  toolCallId: string,
  name: string,
  message: Record<string, unknown>,
) {
  session.emit("assistant.message", { toolRequests: [{ name, toolCallId }], ...message });
  session.emit("tool.execution_start", { toolCallId, toolName: name });
}
