import { expect, it } from "vitest";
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
