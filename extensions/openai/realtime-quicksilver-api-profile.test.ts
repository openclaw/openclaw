import { assert, expect, it, vi } from "vitest";
import { buildOpenAIQuicksilverSessionUpdate } from "./realtime-quicksilver-wire.js";
import {
  AUDIO_ONLY_SDP,
  createBroker,
  postOffer,
  reserveLiveSession,
} from "./realtime-quicksilver.test-helpers.js";

vi.mock("./model-profiles/gpt-live-api.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/gpt-live-api.generated.js")>()),
  OPENAI_GPT_LIVE_API_DEFAULTS: { voice: "quartz" },
}));

it("uses the API profile voice for both reservation and public session creation", async () => {
  const model = "gpt-live-1";
  const fetchImpl = vi.fn<typeof fetch>(async (url) =>
    url === "https://api.openai.com/v1/live/sessions/live_fixture/hangup"
      ? new Response(null, { status: 204 })
      : Response.json(
          { session: { id: "live_fixture" }, transport: { type: "webrtc", sdp: AUDIO_ONLY_SDP } },
          { status: 201 },
        ),
  );
  const { realtime } = createBroker({ fetchImpl });
  try {
    const reservation = await reserveLiveSession(realtime, { model });
    expect(reservation).toMatchObject({ model, voice: "quartz" });
    const response = await postOffer(realtime, {
      token: reservation.clientSecret,
      body: AUDIO_ONLY_SDP,
    });
    expect(response.res.statusCode).toBe(200);
    const body = fetchImpl.mock.calls[0]?.[1]?.body;
    assert(typeof body === "string");
    expect(JSON.parse(body)).toMatchObject({
      session: { model, audio: { output: { voice: "quartz" } } },
    });
  } finally {
    await realtime.cleanup();
  }
});

it.each([
  [undefined, "quartz"],
  ["  ", "quartz"],
  ["spruce", "quartz"],
  [" MaRiN ", "marin"],
] as const)(
  "applies the API fallback only to unset or unsupported voices (%j)",
  (voice, expected) => {
    const model = "gpt-live-1";
    expect(buildOpenAIQuicksilverSessionUpdate({ model, voice })).toMatchObject({
      type: "session.start",
      session: { model, audio: { output: { voice: expected } } },
    });
  },
);

it.each([
  ["gpt-live-1-codex", "quartz", "cove"],
  ["gpt-live-1-preview", "quartz", "marin"],
  ["gpt-live-test-canary", " Cedar ", "cedar"],
])("keeps %s independent of the API profile", (model, voice, expected) => {
  const update = buildOpenAIQuicksilverSessionUpdate({ model, voice });
  expect(update).toMatchObject({
    type: "session.update",
    session: { audio: { output: { voice: expected } } },
  });
  expect(update.session).not.toHaveProperty("model");
});
