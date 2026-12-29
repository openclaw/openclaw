import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import { handleGatewayRequest } from "../server-methods.js";
import { installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import * as identity from "./gateway-client-identity.js";
import type { RespondFn } from "./types.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createBrowserFollowupFixture = useBrowserFollowupFixture();
const PROFILE_CHECK_MS = 200;

it("traces session access and session load without changing the send's steps", async () => {
  await using fixture = await createBrowserFollowupFixture({ active: false });
  const authorizeProfile = identity.authorizeAuthenticatedProfileForMethod;
  const profileCheck = vi
    .spyOn(identity, "authorizeAuthenticatedProfileForMethod")
    .mockImplementation(async (params) => {
      await delay(PROFILE_CHECK_MS);
      return await authorizeProfile(params);
    });
  const events: DiagnosticEventPayload[] = [];
  const previous = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  const stop = onTrustedInternalDiagnosticEvent((event) => events.push(event), {
    include: ["diagnostic.phase.completed"],
  });
  try {
    const respond = vi.fn<RespondFn>();
    await handleGatewayRequest({
      req: {
        type: "req",
        id: fixture.params.idempotencyKey,
        method: "chat.send",
        params: fixture.params,
      },
      client: fixture.client,
      context: fixture.context,
      respond,
      isWebchatConnect: () => true,
    });
    expect(respond.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
    await fixture.finishDispatch();
    await waitForDiagnosticEventsDrained();
    const durations = new Map<string, number>();
    for (const event of events) {
      if (
        event.type === "diagnostic.phase.completed" &&
        event.name.startsWith("chat.send.") &&
        !event.details?.interval &&
        event.details?.stage === "request" &&
        event.durationMs !== undefined
      ) {
        durations.set(event.name.slice("chat.send.".length), event.durationMs);
      }
    }
    const request = [...durations.keys()];
    expect(request.filter((name) => !name.startsWith("detail."))).toEqual([
      "authority",
      "admission",
      "preparation",
      "attachments",
      "persist",
      "runAdmission",
      "effects",
      "response",
    ]);
    expect(request).toEqual(
      expect.arrayContaining(["detail.authority.session_access", "detail.admission.load_session"]),
    );
    // A slow profile check before session access stays out of the session access span.
    expect(profileCheck).toHaveBeenCalled();
    const authority = durations.get("authority") ?? 0;
    const sessionAccess = durations.get("detail.authority.session_access") ?? authority;
    expect(authority - sessionAccess).toBeGreaterThanOrEqual(PROFILE_CHECK_MS - 5);
  } finally {
    profileCheck.mockRestore();
    stop();
    setDiagnosticsEnabledForProcess(previous);
  }
});
