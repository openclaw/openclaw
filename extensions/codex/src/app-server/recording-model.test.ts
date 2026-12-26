import { expect, it } from "vitest";
import { createModelFixture } from "./model-fixture.test-support.js";
import {
  codexModelExcludesAudio,
  listCodexThreadModels,
  resolveCodexRecordingModel,
  startCodexThreadModelScope,
} from "./models.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { createClientHarness } from "./test-support.js";

function attempt() {
  const startup = new AbortController().signal;
  const turn = new AbortController().signal;
  startCodexThreadModelScope(startup, turn);
  return { startup, turn };
}

it.each([false, true])(
  "refreshes unverified thread capabilities once for a recording (audio=%s)",
  async (audio) => {
    let requests = 0;
    const { client } = createClientHarness({
      onWrite(line, send) {
        const { id, method } = JSON.parse(line);
        expect(method).toBe("model/list");
        const enabled = ++requests === 2 ? audio : !audio;
        const data = [createModelFixture("selected", enabled ? ["text", "audio"] : ["text"])];
        send({ id, result: { data, nextCursor: null } });
      },
    });
    const request: CodexAppServerScopedRequest = <T>({
      method,
      requestParams,
    }: Parameters<CodexAppServerScopedRequest>[0]) => client.request<T>(method, requestParams);
    const excludes = async (account: string, signal = attempt().turn) => {
      const selection = await resolveCodexRecordingModel({
        client,
        account,
        signal,
        model: "selected",
        request,
      });
      return codexModelExcludesAudio(client, selection);
    };
    try {
      await listCodexThreadModels(client, request, attempt().startup);
      expect(await excludes("first")).toBe(!audio);
      expect(await excludes("first")).toBe(!audio);
      expect(requests).toBe(2);
      expect(await excludes("second")).toBe(audio);
      expect(requests).toBe(3);
      const current = attempt();
      await listCodexThreadModels(client, request, current.startup);
      expect(await excludes("first", current.turn)).toBe(audio);
      expect(requests).toBe(4);
    } finally {
      client.close();
    }
  },
);
