import { expect, it } from "vitest";
import {
  readBedrockSingleEmbedding,
  readCohereEmbeddingBatch,
} from "./embedding-native-bedrock.js";

it("rejects a missing Cohere row in both parsed and encoded responses", () => {
  const rows = [[3, 4]];
  rows[2] = [5, 12];
  const payload = { embeddings: { float: rows } };

  for (const response of [{ parsedJson: payload }, Buffer.from(JSON.stringify(payload))]) {
    expect(() => readCohereEmbeddingBatch("cohere-v4", response)).toThrow("malformed JSON");
  }
});

it("preserves the transport's signed zero without modifying the parsed response", () => {
  const bytes = Buffer.from('{"embedding":[-0,1]}');
  const parsedJson = { embedding: [-0, 1] };

  expect(readBedrockSingleEmbedding("titan-v2", bytes)).toEqual([-0, 1]);
  expect(readBedrockSingleEmbedding("titan-v2", { parsedJson })).toEqual([0, 1]);
  expect(parsedJson.embedding).toEqual([-0, 1]);
});
