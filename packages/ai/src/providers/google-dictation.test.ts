import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { bindModelInputMessage, modelDictationRecording } from "../transports/dictation.js";
import {
  modelRequestBodyState,
  serializeModelRequestBody,
} from "../transports/model-request-body.js";
import { prepareGoogleDictation } from "./google-dictation.js";
import { projectGoogleMessages } from "./google-messages.js";
import { makeModel } from "./google-shared.test-helpers.js";

const model = { ...makeModel("gemini-test"), catalogInput: ["text", "audio"] };
const inlineData = { mimeType: "audio/wav", data: "YQ==" };
function fixture() {
  const source = { role: "user" as const, content: "hello", timestamp: 1 };
  const messages = [{ ...source }, source, { ...source }];
  const options = {};
  const take = vi.fn<() => string | undefined>().mockReturnValueOnce(inlineData.data);
  modelDictationRecording.set(options, {
    matchesInput: bindModelInputMessage(source),
    take,
    onCompleted() {},
  });
  const contents = projectGoogleMessages({
    model,
    messages,
    replay: "managed",
    requiresToolCallSignature: true,
  });
  return { options, contents, take };
}

it("encodes Gemini dictation only on the bound turn after final payload policy", async () => {
  const { options, contents } = fixture();
  modelRequestBodyState(options).encode = async (payload, finalize) => {
    expect(JSON.stringify(payload)).not.toContain(inlineData.data);
    return serializeModelRequestBody(
      finalize?.({ contents: contents.map((turn) => ({ ...turn })) }),
    );
  };
  const encode = expectDefined(prepareGoogleDictation(model, options), "dictation").prepareBody();
  const { body } = await encode({ contents });
  expect(JSON.parse(new TextDecoder().decode(body)).contents).toEqual([
    contents[0],
    { role: "user", parts: [{ text: "hello" }, { inlineData }] },
    contents[2],
  ]);
  expect(JSON.stringify(contents)).not.toContain(inlineData.data);
  await expect(encode({ contents })).rejects.toThrow("cannot be replayed");
});

it("rejects missing, ambiguous or unsupported Gemini dictation inputs before encoding", async () => {
  const { options, contents, take } = fixture();
  const encode = expectDefined(prepareGoogleDictation(model, options), "dictation").prepareBody();
  for (const text of ["", "  \t"]) {
    await expect(encode({ contents: [{ ...contents[1], parts: [{ text }] }] })).rejects.toThrow(
      "ambiguous",
    );
  }
  await expect(encode({ contents: structuredClone(contents) })).rejects.toThrow("ambiguous");
  await expect(encode({ contents: [...contents, { ...contents[1] }] })).rejects.toThrow(
    "ambiguous",
  );
  expect(() => prepareGoogleDictation({ ...model, catalogInput: ["text"] }, options)).toThrow(
    "unavailable",
  );
  expect(() => prepareGoogleDictation({ ...model, api: "google-vertex" }, options)).toThrow(
    "unavailable",
  );
  expect(take).not.toHaveBeenCalled();
});
