import { expect, it, vi } from "vitest";
import { callGatewayHandler } from "./skills.test-helpers.js";
import { voicewakeHandlers } from "./voicewake.js";

it("rejects non-string wake words without replacing or broadcasting triggers", async () => {
  const broadcastVoiceWakeChanged = vi.fn();
  const context = { broadcastVoiceWakeChanged };
  const set = (triggers: unknown[]) =>
    callGatewayHandler(voicewakeHandlers, "voicewake.set", { triggers }, { context });

  expect(await set(["  hello  "])).toMatchObject({ ok: true, response: { triggers: ["hello"] } });
  for (const triggers of [[null], ["other", 42]]) {
    expect(await set(triggers)).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  }
  expect(broadcastVoiceWakeChanged).toHaveBeenCalledTimes(1);
  expect(await callGatewayHandler(voicewakeHandlers, "voicewake.get", {})).toMatchObject({
    response: { triggers: ["hello"] },
  });
});
