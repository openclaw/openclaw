import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import type { ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { BedrockClient } from "@aws-sdk/client-bedrock";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bedrockCredentialDefaultProvider,
  resolveBedrockCredentialsWithRetry,
} from "./aws-credential-refresh.js";
import { createBedrockStreamClient } from "./bedrock-client.js";
import { bedrockModel, streamEvents, stopEvent, userContext } from "./bedrock.test-support.js";
import { loadBedrockControlPlaneSdk } from "./control-plane.js";
import { createBedrockEmbeddingProvider, hasAwsCredentials } from "./embedding-provider.js";
import { bedrockMemoryEmbeddingProviderAdapter } from "./memory-embedding-adapter.js";
import { streamSimpleBedrock } from "./stream.runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function withAwsServer(handler: RequestListener, endpointEnv: string, run: () => Promise<void>) {
  return withServer(handler, async (url) => {
    vi.stubEnv(endpointEnv, url);
    await run();
  });
}

async function awsFiles(prefix: string, credentials = "") {
  const dir = tempDirs.make(prefix);
  const credentialsFile = path.join(dir, "credentials");
  const configFile = path.join(dir, "config");
  await Promise.all([writeFile(credentialsFile, credentials), writeFile(configFile, "")]);
  return { credentialsFile, configFile };
}

function captureEmbeddingCredentials() {
  const resolved: string[] = [];
  const pending: Promise<void>[] = [];
  vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(function (
    this: BedrockRuntimeClient,
  ) {
    pending.push(
      this.config.credentials().then((credentials) => {
        resolved.push(credentials.accessKeyId);
      }),
    );
    return { $metadata: {}, body: new TextEncoder().encode('{"embedding":[1,0]}') };
  });
  return { resolved, settled: () => Promise.all(pending) };
}

function useAwsFiles(credentialsFile: string, configFile: string) {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith("AWS_"))) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("AWS_CONFIG_FILE", configFile);
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", credentialsFile);
}

it("shares role credentials across embedding batches and refreshes after expiry", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-embedding-role-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  const now = Date.now();
  let generation = "A";
  let credentialRequests = 0;
  const server: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      res.end("synthetic-token");
    } else if (req.url === "/latest/meta-data/iam/security-credentials/") {
      res.end("synthetic-role");
    } else {
      credentialRequests++;
      res.end(
        JSON.stringify({
          Code: "Success",
          AccessKeyId: `TEST_${generation}`,
          SecretAccessKey: "synthetic-secret",
          Token: "synthetic-session",
          Expiration: new Date(now + (generation === "A" ? 3600000 : 14400000)).toISOString(),
        }),
      );
    }
  };
  await withAwsServer(server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    const { resolved, settled } = captureEmbeddingCredentials();
    const { provider } = await createBedrockEmbeddingProvider({ config: {}, model: "" });
    const inputs = Array.from({ length: 20 }, (_, i) => `memory ${i}`);
    expect(await provider.embedBatch(inputs)).toEqual(inputs.map(() => [1, 0]));
    await settled();
    expect(credentialRequests).toBe(1);
    expect(resolved).toEqual(inputs.map(() => "TEST_A"));
    generation = "B";
    vi.spyOn(Date, "now").mockReturnValue(now + 7200000);
    resolved.length = 0;
    expect(await provider.embedBatch(inputs)).toEqual(inputs.map(() => [1, 0]));
    await settled();
    expect(resolved).toEqual(inputs.map(() => "TEST_B"));
    expect(credentialRequests).toBe(2);
  });
});

it("refreshes an unexpired profile role while preserving the Bedrock region", async () => {
  const { credentialsFile, configFile } = await awsFiles(
    "bedrock-embedding-role-region-",
    "[source]\naws_access_key_id = TEST_SOURCE\naws_secret_access_key = synthetic-secret\n",
  );
  const rotate = (role: string) =>
    writeFile(
      configFile,
      `[profile role]\nrole_arn = arn:aws-us-gov:iam::123456789012:role/${role}\nsource_profile = source\n`,
    );
  await rotate("A");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_PROFILE", "role");
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
  const signatures: string[] = [];
  const server: RequestListener = (req, res) => {
    signatures.push(req.headers.authorization ?? "");
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const role = new URLSearchParams(body).get("RoleArn")?.split("/").at(-1);
      res.setHeader("content-type", "text/xml");
      res.end(
        `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>TEST_${role}</AccessKeyId><SecretAccessKey>synthetic-secret</SecretAccessKey><SessionToken>synthetic-session</SessionToken><Expiration>${new Date(Date.now() + 3600000).toISOString()}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      );
    });
  };
  await withAwsServer(server, "AWS_ENDPOINT_URL_STS", async () => {
    const { resolved, settled } = captureEmbeddingCredentials();
    const { provider } = await createBedrockEmbeddingProvider({
      config: {},
      model: "",
      remote: { baseUrl: "https://bedrock-runtime.us-gov-west-1.amazonaws.com" },
    });
    expect(await provider.embed("memory")).toEqual([1, 0]);
    await settled();
    await rotate("B");
    expect(await provider.embed("next memory")).toEqual([1, 0]);
    await settled();
    expect(resolved).toEqual(["TEST_A", "TEST_B"]);
    expect(signatures).toEqual([
      expect.stringContaining("/us-gov-west-1/sts/aws4_request"),
      expect.stringContaining("/us-gov-west-1/sts/aws4_request"),
    ]);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const model = bedrockModel({ reasoning: false });

describe("Bedrock shared credential rotation", () => {
  it.each(["stream", "discovery"] as const)(
    "%s resolves rotated credentials through its own SDK chain",
    async (route) => {
      const { credentialsFile, configFile } = await awsFiles("bedrock-credential-rotation-");
      for (const name of [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_BEARER_TOKEN_BEDROCK",
        "AWS_BEDROCK_SKIP_AUTH",
      ]) {
        vi.stubEnv(name, undefined);
      }
      vi.stubEnv("AWS_PROFILE", "rotation");
      vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", credentialsFile);
      vi.stubEnv("AWS_CONFIG_FILE", configFile);
      vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
      vi.stubEnv("AWS_REGION", "us-east-1");
      const rotate = (generation: string) =>
        writeFile(
          credentialsFile,
          `[rotation]\naws_access_key_id = TEST_${generation}\naws_secret_access_key = synthetic-secret-${generation}\naws_session_token = synthetic-token-${generation}\n`,
        );
      await rotate("A");
      expect((await defaultProvider()()).accessKeyId).toBe("TEST_A");
      const resolved: string[] = [];
      const pendingCredentials: Promise<void>[] = [];
      const capture = async (client: BedrockClient | BedrockRuntimeClient) => {
        const credentials = await client.config.credentials();
        resolved.push(`${credentials.accessKeyId}/${credentials.sessionToken}`);
      };
      vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(function (
        this: BedrockRuntimeClient,
      ) {
        pendingCredentials.push(capture(this));
        return {
          $metadata: {},
          stream: streamEvents([stopEvent]),
        };
      });
      vi.spyOn(BedrockClient.prototype, "send").mockImplementation(function (this: BedrockClient) {
        pendingCredentials.push(capture(this));
        return { $metadata: {}, modelSummaries: [] };
      });
      const invoke = async () => {
        if (route === "stream") {
          const result = await streamSimpleBedrock(model, userContext()).result();
          expect(result.stopReason).toBe("stop");
        } else {
          const sdk = await loadBedrockControlPlaneSdk();
          const client = sdk.createClient("us-east-1");
          try {
            await client.send(sdk.createListFoundationModelsCommand());
          } finally {
            client.destroy();
          }
        }
      };
      await invoke();
      await Promise.all(pendingCredentials);
      await rotate("B");
      await invoke();
      await Promise.all(pendingCredentials);
      expect(resolved).toEqual(["TEST_A/synthetic-token-A", "TEST_B/synthetic-token-B"]);
    },
  );
});

describe("Bedrock credential resolution cancellation", () => {
  it.each(["before", "during"] as const)(
    "does not send or resolve credentials when cancelled %s the payload callback",
    async (when) => {
      const controller = new AbortController();
      const reason = new Error("cancelled before credential resolution");
      if (when === "before") {
        controller.abort(reason);
      }
      const onPayload = vi.fn(() => controller.abort(reason));
      const send = vi.spyOn(BedrockRuntimeClient.prototype, "send");
      const result = await streamSimpleBedrock(model, userContext(), {
        signal: controller.signal,
        onPayload,
      }).result();
      expect(result.stopReason).toBe("aborted");
      expect(send).not.toHaveBeenCalled();
      expect(onPayload).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
    },
  );
});

it("retries a transient IMDSv2 token rejection before failing credential resolution", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-retry-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  const server: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        // A dropped IMDSv2 token exchange: the SDK falls back to v1, which this
        // fixture refuses, so the first whole-chain attempt fails.
        res.destroy();
        return;
      }
      res.end("synthetic-token");
      return;
    }
    if (req.headers["x-aws-ec2-metadata-token"] !== "synthetic-token") {
      res.statusCode = 401;
      res.end("token required");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_RETRY",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    const credentials = await bedrockCredentialDefaultProvider({})();
    expect(credentials.accessKeyId).toBe("TEST_RETRY");
    expect(tokenRequests).toBeGreaterThanOrEqual(2);
  });
});

it("routes the embedding credential probe through token-request recovery", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-probe-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  const server: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        res.destroy();
        return;
      }
      res.end("synthetic-token");
      return;
    }
    if (req.headers["x-aws-ec2-metadata-token"] !== "synthetic-token") {
      res.statusCode = 401;
      res.end("token required");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_PROBE_RETRY",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await expect(hasAwsCredentials()).resolves.toBe(true);
    expect(tokenRequests).toBeGreaterThanOrEqual(2);
  });
});

it.each([
  "profile role requires MFA",
  "The SSO session associated with this profile has expired. Run aws sso login to renew.",
])("does not retry a permanent credential failure: %s", async (message) => {
  const provider = vi.fn<Parameters<typeof resolveBedrockCredentialsWithRetry>[0]>(async () => {
    throw Object.assign(new Error(message), { name: "CredentialsProviderError" });
  });
  await expect(resolveBedrockCredentialsWithRetry(provider, [], [0, 0])).rejects.toThrow(
    message.slice(0, 20),
  );
  expect(provider).toHaveBeenCalledTimes(1);
});

it("does not retry an exhausted chain unless the attempt observed a retryable metadata failure", async () => {
  const provider = vi.fn<Parameters<typeof resolveBedrockCredentialsWithRetry>[0]>(async () => {
    throw Object.assign(new Error("Could not load credentials from any providers"), {
      name: "CredentialsProviderError",
    });
  });
  await expect(resolveBedrockCredentialsWithRetry(provider, [], [0, 0])).rejects.toThrow(
    "Could not load credentials",
  );
  expect(provider).toHaveBeenCalledTimes(1);
});

it("retries an exhausted chain when the attempt observed a retryable metadata failure", async () => {
  let attempts = 0;
  const provider = vi.fn<Parameters<typeof resolveBedrockCredentialsWithRetry>[0]>(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new Error("Could not load credentials from any providers"), {
        name: "CredentialsProviderError",
      });
    }
    return { accessKeyId: "TEST_RECOVERED", secretAccessKey: "synthetic-secret" };
  });
  await expect(
    resolveBedrockCredentialsWithRetry(provider, [], [0, 0], {
      shouldRetryExhaustedChain: () => true,
    }),
  ).resolves.toMatchObject({ accessKeyId: "TEST_RECOVERED" });
  expect(provider).toHaveBeenCalledTimes(2);
});

function withDroppedTokenImds(run: (state: { tokenRequests: number }) => Promise<void>) {
  const state = { tokenRequests: 0 };
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      state.tokenRequests += 1;
      if (state.tokenRequests === 1) {
        res.destroy();
        return;
      }
      res.end("synthetic-token");
      return;
    }
    if (req.headers["x-aws-ec2-metadata-token"] !== "synthetic-token") {
      res.statusCode = 401;
      res.end("token required");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_SIGNED",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  return withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await run(state);
  });
}

type SignedRequest = { url: string; authorization?: string; amzDate?: string };

const CRC32_TABLE = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
});

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeEventStreamMessage(eventType: string, payload: unknown): Buffer {
  const encodeHeader = (name: string, value: string): Buffer => {
    const nameBytes = Buffer.from(name, "utf8");
    const valueBytes = Buffer.from(value, "utf8");
    const buf = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valueBytes.length);
    let offset = 0;
    buf.writeUInt8(nameBytes.length, offset);
    offset += 1;
    nameBytes.copy(buf, offset);
    offset += nameBytes.length;
    buf.writeUInt8(7, offset);
    offset += 1;
    buf.writeUInt16BE(valueBytes.length, offset);
    offset += 2;
    valueBytes.copy(buf, offset);
    return buf;
  };
  const headers = Buffer.concat([
    encodeHeader(":message-type", "event"),
    encodeHeader(":event-type", eventType),
    encodeHeader(":content-type", "application/json"),
  ]);
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const totalLength = 12 + headers.length + body.length + 4;
  const frame = Buffer.alloc(totalLength);
  frame.writeUInt32BE(totalLength, 0);
  frame.writeUInt32BE(headers.length, 4);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
  headers.copy(frame, 12);
  body.copy(frame, 12 + headers.length);
  frame.writeUInt32BE(crc32(frame.subarray(0, totalLength - 4)), totalLength - 4);
  return frame;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function withHttp2Bedrock(run: (url: string, signed: SignedRequest[]) => Promise<void>) {
  const signed: SignedRequest[] = [];
  const server = createHttp2Server();
  server.on("stream", (stream, headers) => {
    stream.setEncoding("utf8");
    stream.on("data", () => {});
    stream.on("end", () => {
      const requestPath = String(headers[":path"] ?? "");
      signed.push({
        url: requestPath,
        authorization: headerValue(headers.authorization),
        amzDate: headerValue(headers["x-amz-date"]),
      });
      // SAFETY: a server-side session only emits ServerHttp2Stream for the "stream" event.
      const serverStream = stream as ServerHttp2Stream;
      if (requestPath.includes("/converse-stream")) {
        serverStream.respond({
          ":status": 200,
          "content-type": "application/vnd.amazon.eventstream",
        });
        serverStream.end(
          Buffer.concat([
            encodeEventStreamMessage("messageStart", { role: "assistant" }),
            encodeEventStreamMessage("contentBlockDelta", {
              contentBlockIndex: 0,
              delta: { text: "ok" },
            }),
            encodeEventStreamMessage("messageStop", { stopReason: "end_turn" }),
            encodeEventStreamMessage("metadata", {
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              metrics: { latencyMs: 1 },
            }),
          ]),
        );
        return;
      }
      const payload = requestPath.includes("/converse")
        ? {
            output: { message: { role: "assistant", content: [{ text: "ok" }] } },
            stopReason: "end_turn",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            metrics: { latencyMs: 1 },
          }
        : { embedding: [0.1, 0.2, 0.3] };
      serverStream.respond({ ":status": 200, "content-type": "application/json" });
      serverStream.end(JSON.stringify(payload));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(url, signed);
  } finally {
    server.close();
  }
}

it("recovers a dropped IMDSv2 token and signs a cold chat request", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-chat-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  await withDroppedTokenImds(async (state) => {
    await withHttp2Bedrock(async (url, signed) => {
      const client = await createBedrockStreamClient(
        bedrockModel({
          id: "amazon.nova-lite-v1:0",
          baseUrl: url,
        }),
        {},
      );
      try {
        const response = await client.send(
          new ConverseCommand({
            modelId: "amazon.nova-lite-v1:0",
            messages: [{ role: "user", content: [{ text: "hi" }] }],
          }),
        );
        expect(response.stopReason).toBe("end_turn");
        expect(state.tokenRequests).toBeGreaterThanOrEqual(2);
        expect(signed).toHaveLength(1);
        expect(signed[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
        expect(signed[0]?.amzDate).toMatch(/^\d{8}T\d{6}Z$/);
      } finally {
        client.destroy();
      }
    });
  });
});

it("sets up memory embeddings and signs a cold embedding request after a dropped token", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-embedding-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  await withDroppedTokenImds(async (state) => {
    await withHttp2Bedrock(async (url, signed) => {
      const created = await bedrockMemoryEmbeddingProviderAdapter.create({
        config: {},
        agentDir: "/tmp/bedrock-proof-agent",
        model: "amazon.titan-embed-text-v1",
        remote: { baseUrl: url },
      });
      if (!created.provider) {
        throw new Error("bedrock memory embedding adapter did not create a provider");
      }
      const vector = await created.provider.embed("hello");
      expect(vector).toHaveLength(3);
      expect(vector[0]).toBeGreaterThan(0);
      expect(state.tokenRequests).toBeGreaterThanOrEqual(2);
      expect(signed.some((request) => request.url.includes("/invoke"))).toBe(true);
      for (const request of signed) {
        expect(request.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
        expect(request.amzDate).toMatch(/^\d{8}T\d{6}Z$/);
      }
    });
  });
});

it("retries a dropped IMDSv2 token when AWS_PROFILE=default has no credentials", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-default-profile-");
  await writeFile(configFile, "[default]\nregion = us-east-1\n");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_PROFILE", "default");
  vi.stubEnv("AWS_REGION", "us-east-1");
  await withDroppedTokenImds(async (state) => {
    const credentials = await bedrockCredentialDefaultProvider({})();
    expect(credentials.accessKeyId).toBe("TEST_SIGNED");
    expect(state.tokenRequests).toBeGreaterThanOrEqual(2);
  });
  await withDroppedTokenImds(async (state) => {
    await expect(hasAwsCredentials()).resolves.toBe(true);
    expect(state.tokenRequests).toBeGreaterThanOrEqual(2);
  });
});

it("retries a dropped IMDSv2 token against a shared-config metadata endpoint", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-config-endpoint-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        res.destroy();
        return;
      }
      res.end("synthetic-token");
      return;
    }
    if (req.headers["x-aws-ec2-metadata-token"] !== "synthetic-token") {
      res.statusCode = 401;
      res.end("token required");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_CONFIG_ENDPOINT",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withServer(imds, async (url) => {
    await writeFile(configFile, `[default]\nec2_metadata_service_endpoint = ${url}\n`);
    const credentials = await bedrockCredentialDefaultProvider({})();
    expect(credentials.accessKeyId).toBe("TEST_CONFIG_ENDPOINT");
    expect(tokenRequests).toBeGreaterThanOrEqual(2);
  });
});

it("honors non-false AWS_EC2_METADATA_DISABLED values without contacting metadata", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-imds-disabled-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "yes");
  let requests = 0;
  const imds: RequestListener = (_req, res) => {
    requests += 1;
    res.statusCode = 500;
    res.end("unexpected");
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    const provider = bedrockCredentialDefaultProvider({});
    await expect(provider()).rejects.toThrow("Could not load credentials");
    expect(requests).toBe(0);
  });
});

it.each([
  { label: "after a successful token PUT", tokenStatus: 200 },
  { label: "after a 404 token PUT", tokenStatus: 404 },
])("does not retry a terminal role-less metadata response $label", async ({ tokenStatus }) => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-no-role-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  let roleRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      res.statusCode = tokenStatus;
      res.end(tokenStatus === 200 ? "synthetic-token" : "not found");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    const startedAt = Date.now();
    const provider = bedrockCredentialDefaultProvider({});
    await expect(provider()).rejects.toThrow("Could not load credentials");
    expect(Date.now() - startedAt).toBeLessThan(700);
    expect(tokenRequests).toBe(1);
    expect(roleRequests).toBe(1);
  });
});

it("retries a transient 503 role lookup after a successful IMDSv2 token PUT", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-role-503-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  let roleRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      if (roleRequests === 1) {
        res.statusCode = 503;
        res.end("service unavailable");
        return;
      }
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_ROLE_503",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    const credentials = await bedrockCredentialDefaultProvider({})();
    expect(credentials.accessKeyId).toBe("TEST_ROLE_503");
    expect(tokenRequests).toBe(2);
    expect(roleRequests).toBe(2);
  });
});

it("stops credential retries when the chat turn is cancelled after a retryable IMDS failure", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-cancel-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  const controller = new AbortController();
  let tokenRequests = 0;
  let roleRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      if (tokenRequests === 1) {
        res.destroy();
        return;
      }
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      res.statusCode = 401;
      res.end("token required");
      setTimeout(() => controller.abort(new Error("user stopped turn")), 20);
      return;
    }
    res.statusCode = 500;
    res.end("unexpected");
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withHttp2Bedrock(async (url, signed) => {
      const startedAt = Date.now();
      const result = await streamSimpleBedrock(
        bedrockModel({ id: "amazon.nova-lite-v1:0", baseUrl: url }),
        userContext(),
        { signal: controller.signal },
      ).result();
      expect(result.stopReason).toBe("aborted");
      expect(Date.now() - startedAt).toBeLessThan(600);
      expect(tokenRequests).toBe(1);
      expect(roleRequests).toBe(1);
      expect(signed).toHaveLength(0);
    });
  });
});

it("preserves the SDK console warning when AWS_PROFILE and static env credentials are both set", async () => {
  const { credentialsFile, configFile } = await awsFiles(
    "bedrock-credential-conflict-warn-",
    "[conflict]\naws_access_key_id = TEST_PROFILE\naws_secret_access_key = synthetic-secret\n",
  );
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_PROFILE", "conflict");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "TEST_ENV");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-env-secret");
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
  vi.stubEnv("AWS_REGION", "us-east-1");
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.resetModules();
  try {
    const { createBedrockStreamClient: freshCreateClient } = await import("./bedrock-client.js");
    const client = await freshCreateClient(bedrockModel(), {});
    try {
      const credentials = await client.config.credentials();
      expect(credentials.accessKeyId).toBe("TEST_PROFILE");
    } finally {
      client.destroy();
    }
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Multiple credential sources detected"),
    );
  } finally {
    vi.resetModules();
  }
});

it.each([
  {
    label: "helper configuration failure",
    message: "token fetch failed: helper configuration missing",
  },
  { label: "instance metadata diagnostic", message: "instance metadata service unavailable" },
])("does not retry a configured credential_process failure: $label", async ({ message }) => {
  const dir = tempDirs.make("bedrock-credential-helper-");
  const counter = path.join(dir, "invocations.txt");
  const helper = path.join(dir, "helper.cjs");
  await writeFile(
    helper,
    `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "x\\n");` +
      `console.error(${JSON.stringify(message)});` +
      `process.exit(1);`,
  );
  const configFile = path.join(dir, "config");
  const credentialsFile = path.join(dir, "credentials");
  await writeFile(
    configFile,
    `[profile helper]
credential_process = "${process.execPath}" "${helper}"
`,
  );
  await writeFile(credentialsFile, "");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_PROFILE", "helper");
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      res.destroy();
      return;
    }
    res.statusCode = 401;
    res.end("token required");
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await expect(defaultProvider({ profile: "helper", ignoreCache: true })()).rejects.toThrow(
      "Could not load credentials",
    );
    const directInvocations = await readFile(counter, "utf8");
    expect(directInvocations.length).toBeGreaterThan(0);
    const helperProvider = bedrockCredentialDefaultProvider({ profile: "helper" });
    await expect(helperProvider()).rejects.toThrow("Could not load credentials");
    expect(await readFile(counter, "utf8")).toBe(directInvocations + directInvocations);
  });
});

it("retries an IMDS HTTP 200 role response whose body times out and signs ConverseStream", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-200-stall-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let roleRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      if (roleRequests === 1) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.flushHeaders();
        return;
      }
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_SIGNED",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withHttp2Bedrock(async (url, signed) => {
      const result = await streamSimpleBedrock(
        bedrockModel({ id: "amazon.nova-lite-v1:0", baseUrl: url }),
        userContext(),
        {},
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(roleRequests).toBeGreaterThanOrEqual(2);
      expect(signed).toHaveLength(1);
      expect(signed[0]?.url).toContain("/converse-stream");
      expect(signed[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      expect(signed[0]?.amzDate).toMatch(/^\d{8}T\d{6}Z$/);
    });
  });
});

it("stops embedding metadata retries when the only caller cancels during backoff", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-embed-cancel-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  const controller = new AbortController();
  let tokenRequests = 0;
  let roleRequests = 0;
  let failToken = false;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      if (failToken && tokenRequests === 2) {
        res.destroy();
        return;
      }
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      if (failToken && roleRequests === 2) {
        res.statusCode = 401;
        res.end("token required");
        setTimeout(() => controller.abort(new Error("batch canceled")), 20);
        return;
      }
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_SIGNED",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withHttp2Bedrock(async (url, signed) => {
      const created = await bedrockMemoryEmbeddingProviderAdapter.create({
        config: {},
        agentDir: "/tmp/bedrock-proof-agent",
        model: "amazon.titan-embed-text-v1",
        remote: { baseUrl: url },
      });
      if (!created.provider) {
        throw new Error("bedrock memory embedding adapter did not create a provider");
      }
      failToken = true;
      await expect(
        created.provider.embedBatch(["hello"], { signal: controller.signal }),
      ).rejects.toThrow("batch canceled");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 300);
      });
      expect(tokenRequests).toBe(2);
      expect(roleRequests).toBe(2);
      expect(signed).toHaveLength(0);
    });
  });
});

it("recovers when an IMDS role response is cut short after HTTP 200", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-truncated-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  let roleRequests = 0;
  let truncateRole = false;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      if (truncateRole && roleRequests === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"Code":"Suc');
        setImmediate(() => res.socket?.destroy());
        return;
      }
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_SIGNED",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withHttp2Bedrock(async (url, signed) => {
      const created = await bedrockMemoryEmbeddingProviderAdapter.create({
        config: {},
        agentDir: "/tmp/bedrock-proof-agent",
        model: "amazon.titan-embed-text-v1",
        remote: { baseUrl: url },
      });
      if (!created.provider) {
        throw new Error("bedrock memory embedding adapter did not create a provider");
      }
      truncateRole = true;
      const vectors = await Promise.race([
        created.provider.embedBatch(["hello"]),
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () =>
              reject(new Error("credential resolution did not settle after the truncated body")),
            2_000,
          );
        }),
      ]);
      expect(vectors).toHaveLength(1);
      expect(vectors[0]).toHaveLength(3);
      expect(signed).toHaveLength(1);
      expect(signed[0]?.url).toContain("/invoke");
      expect(tokenRequests).toBeGreaterThanOrEqual(3);
      expect(roleRequests).toBeGreaterThanOrEqual(3);
    });
  });
});

it("keeps a queued embedding batch off the canceled SDK credential lookup", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-embed-queued-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  const firstController = new AbortController();
  let roleRequests = 0;
  let hangRole = false;
  let releaseRole: (() => void) | undefined;
  const roleStarted = new Promise<void>((resolve) => {
    releaseRole = resolve;
  });
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      if (hangRole && roleRequests === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"Code":');
        releaseRole?.();
        return;
      }
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_SIGNED",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withHttp2Bedrock(async (url, signed) => {
      const created = await bedrockMemoryEmbeddingProviderAdapter.create({
        config: {},
        agentDir: "/tmp/bedrock-proof-agent",
        model: "amazon.titan-embed-text-v1",
        remote: { baseUrl: url },
      });
      if (!created.provider) {
        throw new Error("bedrock memory embedding adapter did not create a provider");
      }
      hangRole = true;
      const first = created.provider.embedBatch(["first"], { signal: firstController.signal });
      await roleStarted;
      firstController.abort(new Error("first batch canceled"));
      // Queued work starts as soon as the canceled batch rejects, while the SDK lookup is
      // still settling the aborted request.
      const second = created.provider.embedBatch(["second"]);
      await expect(first).rejects.toThrow("first batch canceled");
      const vectors = await Promise.race([
        second,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("queued batch reused the canceled lookup")), 2_000);
        }),
      ]);
      expect(vectors).toHaveLength(1);
      expect(vectors[0]).toHaveLength(3);
      expect(signed).toHaveLength(1);
      expect(signed[0]?.url).toContain("/invoke");
      expect(roleRequests).toBeGreaterThanOrEqual(3);
    });
  });
});

it("keeps shared embedding credential recovery alive for another concurrent caller after one cancels", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-embed-shared-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  const firstController = new AbortController();
  const secondController = new AbortController();
  let tokenRequests = 0;
  let failToken = false;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      if (failToken && tokenRequests === 2) {
        res.destroy();
        return;
      }
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      if (failToken && req.headers["x-aws-ec2-metadata-token"] !== "synthetic-token") {
        res.statusCode = 401;
        res.end("token required");
        setTimeout(() => firstController.abort(new Error("first batch canceled")), 20);
        return;
      }
      res.end("synthetic-role");
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_SIGNED",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withHttp2Bedrock(async (url, signed) => {
      const created = await bedrockMemoryEmbeddingProviderAdapter.create({
        config: {},
        agentDir: "/tmp/bedrock-proof-agent",
        model: "amazon.titan-embed-text-v1",
        remote: { baseUrl: url },
      });
      if (!created.provider) {
        throw new Error("bedrock memory embedding adapter did not create a provider");
      }
      failToken = true;
      const first = created.provider.embedBatch(["first"], { signal: firstController.signal });
      const second = created.provider.embedBatch(["second"], { signal: secondController.signal });
      await expect(first).rejects.toThrow("first batch canceled");
      const vectors = await second;
      expect(vectors).toHaveLength(1);
      expect(vectors[0]).toHaveLength(3);
      expect(signed).toHaveLength(1);
      expect(signed[0]?.url).toContain("/invoke");
      expect(signed[0]?.amzDate).toMatch(/^\d{8}T\d{6}Z$/);
      expect(tokenRequests).toBe(4);
    });
  });
});

it("recovers a truncated metadata role response inside an EC2-backed assume-role profile", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-profile-imds-");
  await writeFile(
    configFile,
    "[profile ec2role]\nrole_arn = arn:aws:iam::123456789012:role/proof\ncredential_source = Ec2InstanceMetadata\n",
  );
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_PROFILE", "ec2role");
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  let roleRequests = 0;
  let credentialRequests = 0;
  let stsRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      res.end("synthetic-role");
      return;
    }
    credentialRequests += 1;
    if (credentialRequests <= 2) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"Code":"Suc');
      setImmediate(() => res.socket?.destroy());
      return;
    }
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_IMDS_SOURCE",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  const sts: RequestListener = (req, res) => {
    stsRequests += 1;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      res.setHeader("content-type", "text/xml");
      res.end(
        `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>TEST_ASSUMED</AccessKeyId><SecretAccessKey>synthetic-secret</SecretAccessKey><SessionToken>synthetic-session</SessionToken><Expiration>${new Date(Date.now() + 3600000).toISOString()}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      );
    });
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withServer(sts, async (url) => {
      vi.stubEnv("AWS_ENDPOINT_URL_STS", url);
      const provider = bedrockCredentialDefaultProvider({});
      const credentials = await Promise.race([
        provider(),
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () =>
              reject(
                new Error("profile credential resolution did not settle after the truncated body"),
              ),
            2_000,
          );
        }),
      ]);
      expect(credentials.accessKeyId).toBe("TEST_ASSUMED");
      expect(stsRequests).toBe(1);
      expect(credentialRequests).toBeGreaterThanOrEqual(3);
      expect(tokenRequests).toBeGreaterThanOrEqual(3);
      expect(roleRequests).toBeGreaterThanOrEqual(3);
    });
  });
});

it("keeps a transient STS failure on the SDK's own retry budget", async () => {
  const { credentialsFile, configFile } = await awsFiles(
    "bedrock-credential-sts-",
    "[source]\naws_access_key_id = TEST_SOURCE\naws_secret_access_key = synthetic-secret\n",
  );
  await writeFile(
    configFile,
    "[profile role]\nrole_arn = arn:aws:iam::123456789012:role/proof\nsource_profile = source\n",
  );
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_PROFILE", "role");
  let stsRequests = 0;
  const sts: RequestListener = (req) => {
    stsRequests += 1;
    req.socket.destroy();
  };
  await withServer(sts, async (url) => {
    vi.stubEnv("AWS_ENDPOINT_URL_STS", url);
    const provider = bedrockCredentialDefaultProvider({});
    await expect(provider({})).rejects.toThrow();
    // Only the STS client's own attempts (3); the IMDS wrapper must not rerun the chain.
    expect(stsRequests).toBe(3);
  });
});

it("does not rerun a successful IMDS chain after a transient AssumeRole failure", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-sts-imds-");
  await writeFile(
    configFile,
    "[profile ec2role]\nrole_arn = arn:aws:iam::123456789012:role/proof\ncredential_source = Ec2InstanceMetadata\n",
  );
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_PROFILE", "ec2role");
  let tokenRequests = 0;
  let roleRequests = 0;
  let credentialRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      res.end("synthetic-token");
      return;
    }
    if (req.url === "/latest/meta-data/iam/security-credentials/") {
      roleRequests += 1;
      res.end("synthetic-role");
      return;
    }
    credentialRequests += 1;
    res.end(
      JSON.stringify({
        Code: "Success",
        AccessKeyId: "TEST_IMDS_SOURCE",
        SecretAccessKey: "synthetic-secret",
        Token: "synthetic-session",
        Expiration: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };
  let stsRequests = 0;
  const sts: RequestListener = (req) => {
    stsRequests += 1;
    req.socket.destroy();
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withServer(sts, async (url) => {
      vi.stubEnv("AWS_ENDPOINT_URL_STS", url);
      const provider = bedrockCredentialDefaultProvider({});
      await expect(provider({})).rejects.toThrow();
      // A completed IMDS lookup is not retry evidence: only the STS client's own
      // attempts may run, and the metadata service must not be asked again.
      expect(stsRequests).toBe(3);
      expect(tokenRequests).toBe(1);
      expect(roleRequests).toBe(1);
      expect(credentialRequests).toBe(1);
    });
  });
});

it("keeps a container endpoint that reuses the metadata path on the SDK budget", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-container-alias-");
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_REGION", "us-east-1");
  let containerRequests = 0;
  const container: RequestListener = (_req, res) => {
    containerRequests += 1;
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("metadata unavailable");
  };
  await withServer(container, async (url) => {
    vi.stubEnv(
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      `${url}/latest/meta-data/iam/security-credentials/proof`,
    );
    vi.stubEnv("AWS_CONTAINER_AUTHORIZATION_TOKEN", "proof-token");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    // The metadata endpoint shares the container host: only the selected provider may
    // decide whether a request is metadata traffic.
    vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", url);
    const provider = bedrockCredentialDefaultProvider({ maxRetries: 0 });
    await expect(provider({})).rejects.toThrow();
    // The container lookups never read an IMDS token: the wrapper must leave them on
    // the SDK's own budget instead of rerunning the whole chain as metadata recovery.
    expect(containerRequests).toBe(2);
  });
});

it("does not carry profile metadata evidence into the container provider", async () => {
  const { credentialsFile, configFile } = await awsFiles("bedrock-credential-mixed-provider-");
  await writeFile(
    configFile,
    "[profile ec2role]\nrole_arn = arn:aws:iam::123456789012:role/proof\ncredential_source = Ec2InstanceMetadata\n",
  );
  useAwsFiles(credentialsFile, configFile);
  vi.stubEnv("AWS_PROFILE", "ec2role");
  vi.stubEnv("AWS_REGION", "us-east-1");
  let tokenRequests = 0;
  let roleRequests = 0;
  const imds: RequestListener = (req, res) => {
    if (req.url === "/latest/api/token") {
      tokenRequests += 1;
      res.end("synthetic-token");
      return;
    }
    roleRequests += 1;
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("metadata unavailable");
  };
  let containerRequests = 0;
  const container: RequestListener = (_req, res) => {
    containerRequests += 1;
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("container unavailable");
  };
  await withAwsServer(imds, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
    await withServer(container, async (url) => {
      vi.stubEnv(
        "AWS_CONTAINER_CREDENTIALS_FULL_URI",
        `${url}/latest/meta-data/iam/security-credentials/proof`,
      );
      vi.stubEnv("AWS_CONTAINER_AUTHORIZATION_TOKEN", "proof-token");
      const provider = bedrockCredentialDefaultProvider({ maxRetries: 0 });
      await expect(provider({})).rejects.toThrow();
      expect(tokenRequests).toBe(1);
      expect(roleRequests).toBeGreaterThanOrEqual(1);
      expect(containerRequests).toBe(2);
    });
  });
});
