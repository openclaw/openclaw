import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";

// mock-isolation: the terminal path reads runtime config, which is not under test.
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => ({}) }));
// mock-isolation: the terminal path reads session rows from the store worker, not under test.
vi.mock("./session-utils-store-worker.js", () => ({ loadGatewaySessionRow: () => null }));

afterEach(() => clearAgentRunContext("run-managed-media"));

it.each(["immediate", "held"])(
  "notifies for a media-only reply with %s terminal delivery",
  async (timing) => {
    const runId = "run-managed-media";
    const sessionKey = "session-managed-media";
    const media = "./attachment-catalog-tiny/demo.jpg";
    const text = `MEDIA:${media}`;
    registerAgentRunContext(runId, { sessionKey });
    const h = createAgentEventTestHarness();
    h.registerNamed("managed-media");
    await h.emit(runId, "assistant", { itemId: "attachment", text, managedMediaUrls: [media] });
    const publication = createDeferred<boolean>();
    if (timing === "held") {
      h.handler.retireTranscript(
        {
          sessionKey,
          assistantItemIds: ["attachment"],
          message: { role: "assistant", content: [{ type: "text", text }], __openclaw: { runId } },
        },
        publication.promise,
      );
    }
    await h.end(runId);
    if (timing === "held") {
      expect(h.chat().some(([, payload]) => payload.state === "final")).toBe(false);
    }
    publication.resolve(true);
    await h.handler.dispose();
    const [, payload, opts] = h.chat().at(-1)!;
    expect(payload).toMatchObject({ state: "final", message: undefined });
    expect(resolveEventNotificationIntent("chat", payload, opts)?.category).toBe("agent-finished");
    expect(opts?.notificationRun).toEqual({ automation: false, replied: true });
  },
);
