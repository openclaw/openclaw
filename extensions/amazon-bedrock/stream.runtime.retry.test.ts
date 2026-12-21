import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import * as bedrockClient from "./bedrock-client.js";
import { bedrockModel, png, userContext } from "./bedrock.test-support.js";
import { streamSimpleBedrock } from "./stream.runtime.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("preserves SDK Document and blob normalization without policy preparation", async ({
  signal,
}) => {
  const requests: unknown[] = [];
  let codecWorkAtRequest: number[] | undefined;
  let observeRequest: (() => void) | undefined;
  await withServer(
    (request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push(JSON.parse(body));
        observeRequest?.();
        response.writeHead(500, {
          "content-type": "application/json",
          "x-amzn-errortype": "InternalServerException",
        });
        response.end(JSON.stringify({ message: "fixture failure" }));
      });
    },
    async (baseUrl) => {
      const client = new BedrockRuntimeClient({
        endpoint: baseUrl,
        region: "us-east-1",
        credentials: { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key" },
        maxAttempts: 1,
        requestHandler: new NodeHttpHandler(),
      });
      try {
        const codec = client.config.protocol?.getPayloadCodec();
        if (!codec) {
          throw new Error("Expected the pinned Bedrock SDK payload codec");
        }
        const createSerializer = vi.spyOn(codec, "createSerializer");
        const createDeserializer = vi.spyOn(codec, "createDeserializer");
        observeRequest = () => {
          codecWorkAtRequest = [
            createSerializer.mock.calls.length,
            createDeserializer.mock.calls.length,
          ];
        };
        vi.spyOn(bedrockClient, "createBedrockStreamClient").mockResolvedValue(client);
        const document = { text: "fixture", values: [1, true, null, { nested: "value" }] };
        const result = await streamSimpleBedrock(
          bedrockModel({ baseUrl, input: ["text", "image"] }),
          {
            messages: [
              {
                role: "user",
                timestamp: 0,
                content: [
                  { type: "text", text: "Inspect the fixture" },
                  { type: "image", mimeType: "image/png", data: png },
                ],
              },
            ],
          },
          {
            signal,
            onPayload: (payload) => {
              if (typeof payload !== "object" || payload === null) {
                throw new Error("Expected a Bedrock request object");
              }
              Reflect.set(payload, "additionalModelRequestFields", document);
              Reflect.set(payload, "unknownCycle", payload);
              return payload;
            },
          },
        ).result();

        expect(result).toMatchObject({ stopReason: "error" });
        expect(result.errorMessage).toContain("fixture failure");
        expect(result.errorCode).not.toBe("model_request_policy_denied");
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          messages: [
            {
              role: "user",
              content: expect.arrayContaining([
                { text: "Inspect the fixture" },
                { image: { format: "png", source: { bytes: png } } },
              ]),
            },
          ],
          additionalModelRequestFields: document,
        });
        expect(requests[0]).not.toHaveProperty("unknownCycle");
        expect(requests[0]).not.toHaveProperty("modelId");
        expect(createSerializer).not.toHaveBeenCalled();
        expect(codecWorkAtRequest).toEqual([0, 0]);
      } finally {
        client.destroy();
      }
    },
  );
});

it.for([
  { status: 429, type: "ThrottlingException", message: "Throttling error: fixture failure" },
  {
    status: 500,
    type: "InternalServerException",
    message: "Internal server error: fixture failure",
  },
  { status: 400, type: "ValidationException", message: "Validation error: fixture failure" },
])("returns $type to the retry owner after one physical request", async (error, { signal }) => {
  vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "1");
  vi.stubEnv("AWS_BEDROCK_FORCE_HTTP1", "1");
  vi.stubEnv("AWS_MAX_ATTEMPTS", "3");
  let requests = 0;
  await withServer(
    (request, response) => {
      request.resume();
      requests += 1;
      response.writeHead(error.status, {
        "content-type": "application/json",
        "x-amzn-errortype": error.type,
      });
      response.end(JSON.stringify({ message: "fixture failure" }));
    },
    async (baseUrl) => {
      const result = await streamSimpleBedrock(bedrockModel({ baseUrl }), userContext(), {
        signal,
      }).result();
      expect(result).toMatchObject({ stopReason: "error", errorMessage: error.message });
      expect(requests).toBe(1);
    },
  );
});
