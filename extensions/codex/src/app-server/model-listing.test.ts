import { expect, it, vi } from "vitest";
import { createModelFixture } from "./model-fixture.test-support.js";
import {
  codexModelExcludesAudio,
  listCodexThreadModels,
  readModelListResult,
  startCodexModelListing,
} from "./models.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { createClientHarness } from "./test-support.js";

function page(audio: boolean, model = "selected") {
  return {
    data: [createModelFixture(model, audio ? ["text", "audio"] : ["text"])],
    nextCursor: null,
  };
}

it.each([false, true])("uses the newest applicable input listing (audio=%s)", async (audio) => {
  const harness = createClientHarness();
  const { client } = harness;
  const list = () =>
    listCodexThreadModels(
      client,
      <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
        client.request<T>(method, requestParams),
    );
  const respond = async (n: number, enabled: boolean, model?: string) => {
    const request = JSON.parse(await harness.waitForWrite(n));
    expect(request.method).toBe("model/list");
    harness.send({ id: request.id, result: page(enabled, model) });
  };
  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(now);
  try {
    const prior = { ...startCodexModelListing(), models: readModelListResult(page(!audio)).models };
    const slow = list();
    await harness.waitForWrite(0);
    const current = list();
    await respond(1, audio);
    await current;
    await respond(0, !audio);
    await slow;
    expect(codexModelExcludesAudio(client, "selected", prior)).toBe(!audio);
    const other = list();
    await respond(2, !audio, "other");
    await other;
    expect(codexModelExcludesAudio(client, "selected")).toBe(!audio);
    const newer = { ...startCodexModelListing(), models: readModelListResult(page(!audio)).models };
    expect(codexModelExcludesAudio(client, "selected", newer, prior)).toBe(audio);
    clock.mockReturnValue(now + 300_001);
    expect(codexModelExcludesAudio(client, "selected", newer)).toBe(false);
  } finally {
    clock.mockRestore();
    client.close();
  }
});
