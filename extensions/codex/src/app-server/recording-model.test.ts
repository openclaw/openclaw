import { expect, it, vi } from "vitest";
import { createModelFixture } from "./model-fixture.test-support.js";
import {
  codexModelExcludesAudio,
  listCodexThreadModels,
  resolveCodexRecordingModel,
} from "./models.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { createClientHarness } from "./test-support.js";

it.each([false, true])(
  "refreshes unverified thread capabilities once for a recording (audio=%s)",
  async (audio) => {
    let requests = 0;
    const { client } = createClientHarness({
      onWrite(line, send) {
        const { id, method } = JSON.parse(line);
        expect(method).toBe("model/list");
        const enabled = [!audio, audio, !audio, !audio, audio][requests++];
        const data = [createModelFixture("selected", enabled ? ["text", "audio"] : ["text"])];
        send({ id, result: { data, nextCursor: null } });
      },
    });
    const request: CodexAppServerScopedRequest = <T>({
      method,
      requestParams,
    }: Parameters<CodexAppServerScopedRequest>[0]) => client.request<T>(method, requestParams);
    const excludes = async (account: string) => {
      const selection = await resolveCodexRecordingModel({
        client,
        account,
        model: "selected",
        request,
      });
      return codexModelExcludesAudio(client, selection);
    };
    try {
      await listCodexThreadModels(client, request);
      expect(await excludes("first")).toBe(!audio);
      expect(await excludes("first")).toBe(!audio);
      expect(requests).toBe(2);
      expect(await excludes("second")).toBe(audio);
      expect(requests).toBe(3);
      const before = await resolveCodexRecordingModel({
        client,
        account: "second",
        model: "selected",
        request,
      });
      await listCodexThreadModels(client, request);
      expect(codexModelExcludesAudio(client, before)).toBeUndefined();
      expect(await excludes("first")).toBe(!audio);
      expect(requests).toBe(5);
    } finally {
      client.close();
    }
  },
);

it("does not borrow a concurrent recording lookup when its own list omits the model", async () => {
  const harness = createClientHarness();
  const { client } = harness;
  const check = () =>
    resolveCodexRecordingModel({
      client,
      account: "destination",
      accountChanged: true,
      model: "selected",
      request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
        client.request<T>(method, requestParams),
    });
  try {
    const first = check();
    const second = check();
    const a = JSON.parse(await harness.waitForWrite(0));
    const b = JSON.parse(await harness.waitForWrite(1));
    harness.send({
      id: a.id,
      result: { data: [createModelFixture("selected", ["text", "audio"])], nextCursor: null },
    });
    expect(codexModelExcludesAudio(client, await first)).toBe(false);
    harness.send({ id: b.id, result: { data: [], nextCursor: null } });
    expect(codexModelExcludesAudio(client, await second)).toBeUndefined();
  } finally {
    client.close();
  }
});

it("withholds audio when the destination lookup expires before its last page", async () => {
  const harness = createClientHarness();
  const { client } = harness;
  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(now);
  try {
    const lookup = resolveCodexRecordingModel({
      client,
      account: "destination",
      accountChanged: true,
      model: "selected",
      request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
        client.request<T>(method, requestParams),
    });
    const first = JSON.parse(await harness.waitForWrite(0));
    harness.send({
      id: first.id,
      result: { data: [createModelFixture("selected", ["text", "audio"])], nextCursor: "more" },
    });
    const last = JSON.parse(await harness.waitForWrite(1));
    clock.mockReturnValue(now + 301_000);
    harness.send({ id: last.id, result: { data: [], nextCursor: null } });
    expect(codexModelExcludesAudio(client, await lookup)).toBeUndefined();
  } finally {
    clock.mockRestore();
    client.close();
  }
});
