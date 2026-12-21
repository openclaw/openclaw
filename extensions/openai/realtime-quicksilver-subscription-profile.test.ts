import { assert, expect, it, vi } from "vitest";
import { buildOpenAIQuicksilverSessionUpdate } from "./realtime-quicksilver-wire.js";
import {
  AUDIO_ONLY_SDP,
  createBroker,
  createCallResponse,
  postOffer,
  reserveSession,
} from "./realtime-quicksilver.test-helpers.js";

vi.mock("./model-profiles/gpt-live-subscription.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/gpt-live-subscription.generated.js")>()),
  OPENAI_GPT_LIVE_SUBSCRIPTION_DEFAULTS: { voice: "spruce" },
}));

it.each([
  ["gpt-live-1-codex", undefined, "spruce"],
  ["gpt-live-1.1-codex", "  ", "spruce"],
  ["gpt-live-1-codex", "marin", "spruce"],
  ["gpt-live-1.1-codex", " CoVe ", "cove"],
  ["gpt-live-1.2-codex", "marin", "spruce"],
  ["gpt-live-1.2-codex", " CoVe ", "cove"],
] as const)(
  "carries the resolved %s voice %j through reservation and both sessions",
  async (model, voice, expected) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => createCallResponse());
    const { realtime, runAgentConsult } = createBroker({ fetchImpl });
    try {
      const input = { model, voice };
      const reservation = await reserveSession(
        realtime,
        { ...input, providerConfig: {}, runAgentConsult },
        { type: "oauth", token: "synthetic-oauth", accountId: "synthetic-account" },
      );
      expect(reservation).toMatchObject({ model, voice: expected });
      const response = await postOffer(realtime, {
        token: reservation.clientSecret,
        body: AUDIO_ONLY_SDP,
      });
      expect(response.res.statusCode).toBe(200);
      const body = fetchImpl.mock.calls[0]?.[1]?.body;
      assert(typeof body === "string");
      const audio = { output: { voice: expected } };
      expect(JSON.parse(body)).toMatchObject({ session: { model, audio } });
      const update = buildOpenAIQuicksilverSessionUpdate(input);
      expect(update).toMatchObject({ type: "session.update", session: { audio } });
      expect(update.session).not.toHaveProperty("model");
    } finally {
      await realtime.cleanup();
    }
  },
);

it.each([
  ["gpt-live-1", "session.start"],
  ["gpt-live-1-codex-preview", "session.update"],
])("keeps the %s voice independent of the subscription profile", (model, type) => {
  expect(buildOpenAIQuicksilverSessionUpdate({ model, voice: "spruce" })).toMatchObject({
    type,
    session: { audio: { output: { voice: "marin" } } },
  });
});
