import { readFile, writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import {
  createServer as createHttp2Server,
  type Http2ServerRequest,
  type Http2ServerResponse,
  type ServerHttp2Session,
} from "node:http2";
import path from "node:path";
import { crc32 } from "node:zlib";
import { BedrockClient } from "@aws-sdk/client-bedrock";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bedrockModel, streamEvents, stopEvent, userContext } from "./bedrock.test-support.js";
import { loadBedrockControlPlaneSdk, runBedrockControlPlaneRequest } from "./control-plane.js";
import { discoverBedrockModels } from "./discovery.js";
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

describe("Bedrock IMDSv2 recovery and shared caching", () => {
  type ImdsV2State = {
    failTokenAttempts: number;
    failAllTokenRequests: boolean;
    truncateTokenAttempts: number;
    truncateAllTokenRequests: boolean;
    roleListNotFound: boolean;
    tokenDelayMs: number;
    generation: string;
    expirationMs: number;
    tokenRequests: number;
    roleListRequests: number;
    credentialRequests: number;
    imdsV1RejectedRequests: number;
    onImdsV1Rejected?: () => void;
  };

  type CapturedBedrockHttpRequest = {
    method: string;
    path: string;
    authorization: string | undefined;
    securityToken: string | undefined;
  };

  function encodeEventStreamFrame(eventType: string, payload: Record<string, unknown>): Buffer {
    const headerChunks: Buffer[] = [];
    for (const [name, value] of [
      [":message-type", "event"],
      [":event-type", eventType],
      [":content-type", "application/json"],
    ] as const) {
      const nameBytes = Buffer.from(name, "utf8");
      const valueBytes = Buffer.from(value, "utf8");
      const chunk = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valueBytes.length);
      chunk.writeUInt8(nameBytes.length, 0);
      nameBytes.copy(chunk, 1);
      chunk.writeUInt8(7, 1 + nameBytes.length);
      chunk.writeUInt16BE(valueBytes.length, 2 + nameBytes.length);
      valueBytes.copy(chunk, 4 + nameBytes.length);
      headerChunks.push(chunk);
    }
    const headersBuf = Buffer.concat(headerChunks);
    const bodyBuf = Buffer.from(JSON.stringify(payload), "utf8");
    const totalLen = 12 + headersBuf.length + bodyBuf.length + 4;
    const frame = Buffer.alloc(totalLen);
    frame.writeUInt32BE(totalLen, 0);
    frame.writeUInt32BE(headersBuf.length, 4);
    frame.writeUInt32BE(crc32(frame.subarray(0, 8)) >>> 0, 8);
    headersBuf.copy(frame, 12);
    bodyBuf.copy(frame, 12 + headersBuf.length);
    frame.writeUInt32BE(crc32(frame.subarray(0, totalLen - 4)) >>> 0, totalLen - 4);
    return frame;
  }

  async function withBedrockRuntimeHttp2Server(
    run: (url: string, requests: CapturedBedrockHttpRequest[]) => Promise<void>,
  ) {
    const requests: CapturedBedrockHttpRequest[] = [];
    const sessions = new Set<ServerHttp2Session>();
    const server = createHttp2Server((req: Http2ServerRequest, res: Http2ServerResponse) => {
      const requestPath = typeof req.headers[":path"] === "string" ? req.headers[":path"] : "";
      const method = typeof req.headers[":method"] === "string" ? req.headers[":method"] : "";
      const authorization =
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      const securityToken =
        typeof req.headers["x-amz-security-token"] === "string"
          ? req.headers["x-amz-security-token"]
          : undefined;
      requests.push({ method, path: requestPath, authorization, securityToken });
      req.resume();
      if (requestPath.includes("/invoke")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ embedding: [3, 4] }));
        return;
      }
      if (requestPath.includes("/converse-stream")) {
        res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        res.end(
          Buffer.concat([
            encodeEventStreamFrame("messageStart", { role: "assistant" }),
            encodeEventStreamFrame("contentBlockDelta", {
              contentBlockIndex: 0,
              delta: { text: "ok" },
            }),
            encodeEventStreamFrame("contentBlockStop", { contentBlockIndex: 0 }),
            encodeEventStreamFrame("messageStop", { stopReason: "end_turn" }),
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    server.on("session", (session) => {
      sessions.add(session);
      session.on("close", () => sessions.delete(session));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address for Bedrock HTTP/2 test server");
    }
    try {
      await run(`http://127.0.0.1:${address.port}`, requests);
    } finally {
      for (const session of sessions) {
        session.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  function createBedrockControlPlaneHandler(
    requests: CapturedBedrockHttpRequest[],
  ): RequestListener {
    return (req, res) => {
      requests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        authorization:
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        securityToken:
          typeof req.headers["x-amz-security-token"] === "string"
            ? req.headers["x-amz-security-token"]
            : undefined,
      });
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ modelSummaries: [] }));
    };
  }

  function createImdsV2Server(initial: Partial<ImdsV2State> = {}) {
    const state: ImdsV2State = {
      failTokenAttempts: 0,
      failAllTokenRequests: false,
      truncateTokenAttempts: 0,
      truncateAllTokenRequests: false,
      roleListNotFound: false,
      tokenDelayMs: 0,
      generation: "A",
      expirationMs: Date.now() + 3_600_000,
      tokenRequests: 0,
      roleListRequests: 0,
      credentialRequests: 0,
      imdsV1RejectedRequests: 0,
      ...initial,
    };
    const handler: RequestListener = (req, res) => {
      if (req.method === "PUT" && req.url === "/latest/api/token") {
        state.tokenRequests += 1;
        const respond = () => {
          if (
            state.truncateAllTokenRequests ||
            state.tokenRequests <= state.truncateTokenAttempts
          ) {
            res.writeHead(200, { "content-length": "20" });
            res.flushHeaders();
            setTimeout(() => req.socket.end(), 10);
            return;
          }
          if (state.failAllTokenRequests || state.tokenRequests <= state.failTokenAttempts) {
            res.writeHead(503);
            res.end("Service Unavailable");
            return;
          }
          res.end("synthetic-token");
        };
        if (state.tokenDelayMs > 0) {
          setTimeout(respond, state.tokenDelayMs);
        } else {
          respond();
        }
        return;
      }
      if (req.headers["x-aws-ec2-metadata-token"] !== "synthetic-token") {
        state.imdsV1RejectedRequests += 1;
        res.writeHead(401);
        res.end("Unauthorized", () => {
          state.onImdsV1Rejected?.();
        });
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/") {
        state.roleListRequests += 1;
        if (state.roleListNotFound) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        res.end("synthetic-role");
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/synthetic-role") {
        state.credentialRequests += 1;
        res.end(
          JSON.stringify({
            Code: "Success",
            AccessKeyId: `TEST_${state.generation}`,
            SecretAccessKey: "synthetic-secret",
            Token: `synthetic-session-${state.generation}`,
            Expiration: new Date(state.expirationMs).toISOString(),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    };
    return { state, handler };
  }

  async function setupEmptyAwsEnv(prefix: string) {
    const { credentialsFile, configFile } = await awsFiles(prefix);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
  }

  it.each(["stream", "discovery", "embedding", "probe"] as const)(
    "recovers from transient IMDSv2 token PUT failure on unmocked %s",
    async (surface) => {
      await setupEmptyAwsEnv(`bedrock-imds-retry-${surface}-`);
      const { state, handler } = createImdsV2Server({ failTokenAttempts: 1 });
      await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
        if (surface === "probe") {
          await expect(hasAwsCredentials()).resolves.toBe(true);
        } else if (surface === "discovery") {
          const requests: CapturedBedrockHttpRequest[] = [];
          await withAwsServer(
            createBedrockControlPlaneHandler(requests),
            "AWS_ENDPOINT_URL_BEDROCK",
            async () => {
              const sdk = await loadBedrockControlPlaneSdk();
              const client = sdk.createClient("us-east-1");
              try {
                const response = await client.send(sdk.createListFoundationModelsCommand());
                expect(response.modelSummaries).toEqual([]);
              } finally {
                client.destroy();
              }
            },
          );
          expect(requests).toHaveLength(1);
          expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
          expect(requests[0]?.securityToken).toBe("synthetic-session-A");
        } else if (surface === "embedding") {
          await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
            const { provider } = await bedrockMemoryEmbeddingProviderAdapter.create({
              config: {},
              agentDir: tempDirs.make("bedrock-agent-"),
              model: "",
              remote: { baseUrl },
            });
            await expect(provider?.embed("memory")).resolves.toEqual([0.6, 0.8]);
            expect(requests).toHaveLength(1);
            expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
            expect(requests[0]?.securityToken).toBe("synthetic-session-A");
          });
        } else {
          await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
            const result = await streamSimpleBedrock(
              bedrockModel({ baseUrl, reasoning: false }),
              userContext(),
            ).result();
            expect(result.stopReason).toBe("stop");
            expect(result.content).toEqual([{ type: "text", text: "ok" }]);
            expect(requests).toHaveLength(1);
            expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
            expect(requests[0]?.securityToken).toBe("synthetic-session-A");
          });
        }
        expect(state.imdsV1RejectedRequests).toBe(1);
        expect(state.tokenRequests).toBe(2);
        expect(state.credentialRequests).toBe(1);
      });
    },
  );

  it("reuses IMDS credentials across unmocked Bedrock surfaces and falls back to still-valid cached credentials when pre-expiry refresh fails", async () => {
    await setupEmptyAwsEnv("bedrock-imds-shared-");
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const { state, handler } = createImdsV2Server({
      failTokenAttempts: 1,
      generation: "A",
      expirationMs: now + 3_600_000,
    });
    const controlRequests: CapturedBedrockHttpRequest[] = [];
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withAwsServer(
        createBedrockControlPlaneHandler(controlRequests),
        "AWS_ENDPOINT_URL_BEDROCK",
        async () => {
          await withBedrockRuntimeHttp2Server(async (baseUrl, runtimeRequests) => {
            const streamModel = bedrockModel({ baseUrl, reasoning: false });
            const adapterResult = await bedrockMemoryEmbeddingProviderAdapter.create({
              config: {},
              agentDir: tempDirs.make("bedrock-agent-"),
              model: "",
              remote: { baseUrl },
            });
            expect(adapterResult.provider?.id).toBe("bedrock");

            const sdk = await loadBedrockControlPlaneSdk();
            const controlClient = sdk.createClient("us-east-1");
            const [firstTurn, secondTurn, firstEmbedding] = await Promise.all([
              streamSimpleBedrock(streamModel, userContext()).result(),
              streamSimpleBedrock(streamModel, userContext()).result(),
              adapterResult.provider?.embed("first"),
              controlClient.send(sdk.createListFoundationModelsCommand()).finally(() => {
                controlClient.destroy();
              }),
            ]);
            expect(firstTurn.stopReason).toBe("stop");
            expect(secondTurn.stopReason).toBe("stop");
            expect(firstEmbedding).toEqual([0.6, 0.8]);
            await expect(adapterResult.provider?.embed("second")).resolves.toEqual([0.6, 0.8]);
            await expect(hasAwsCredentials()).resolves.toBe(true);

            expect(state.imdsV1RejectedRequests).toBe(1);
            expect(state.tokenRequests).toBe(2);
            expect(state.credentialRequests).toBe(1);
            expect(controlRequests).toHaveLength(1);
            expect(runtimeRequests).toHaveLength(4);
            for (const req of [...runtimeRequests, ...controlRequests]) {
              expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
              expect(req.securityToken).toBe("synthetic-session-A");
            }

            runtimeRequests.length = 0;
            state.failAllTokenRequests = true;
            dateNowSpy.mockReturnValue(now + 3_600_000 - 120_000);
            const staleTurn = await streamSimpleBedrock(streamModel, userContext()).result();
            expect(staleTurn.stopReason).toBe("stop");
            await expect(adapterResult.provider?.embed("stale")).resolves.toEqual([0.6, 0.8]);
            expect(runtimeRequests).toHaveLength(2);
            for (const req of runtimeRequests) {
              expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
              expect(req.securityToken).toBe("synthetic-session-A");
            }

            runtimeRequests.length = 0;
            state.failAllTokenRequests = false;
            state.generation = "B";
            state.expirationMs = now + 14_400_000;
            dateNowSpy.mockReturnValue(now + 7_200_000);
            const refreshedTurn = await streamSimpleBedrock(streamModel, userContext()).result();
            expect(refreshedTurn.stopReason).toBe("stop");
            expect(runtimeRequests).toHaveLength(1);
            expect(runtimeRequests[0]?.authorization).toMatch(
              /^AWS4-HMAC-SHA256 Credential=TEST_B\//,
            );
            expect(runtimeRequests[0]?.securityToken).toBe("synthetic-session-B");
            expect(state.credentialRequests).toBe(2);

            runtimeRequests.length = 0;
            state.failAllTokenRequests = true;
            dateNowSpy.mockReturnValue(now + 20_000_000);
            const expiredTurn = await streamSimpleBedrock(streamModel, userContext()).result();
            expect(expiredTurn.stopReason).toBe("error");
            expect(expiredTurn.errorMessage).toContain(
              "Could not load credentials from any providers",
            );
            expect(runtimeRequests).toHaveLength(0);
          });
        },
      );
    });
  });

  it("allows embedding setup when IMDSv2 token response exceeds 1s", async () => {
    await setupEmptyAwsEnv("bedrock-imds-slow-probe-");
    const { state, handler } = createImdsV2Server({ tokenDelayMs: 1_150 });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const result = await bedrockMemoryEmbeddingProviderAdapter.create({
          config: {},
          agentDir: tempDirs.make("bedrock-agent-"),
          model: "",
          remote: { baseUrl },
        });
        expect(result.provider?.id).toBe("bedrock");
        await expect(result.provider?.embed("slow imds")).resolves.toEqual([0.6, 0.8]);
        expect(state.credentialRequests).toBe(1);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
      });
    });
  });

  it("isolates cached IMDS credentials across distinct metadata endpoints", async () => {
    await setupEmptyAwsEnv("bedrock-imds-isolation-");
    const first = createImdsV2Server({ generation: "FIRST" });
    const second = createImdsV2Server({ generation: "SECOND" });
    const resolveViaControlPlane = async () => {
      const requests: CapturedBedrockHttpRequest[] = [];
      await withAwsServer(
        createBedrockControlPlaneHandler(requests),
        "AWS_ENDPOINT_URL_BEDROCK",
        async () => {
          const sdk = await loadBedrockControlPlaneSdk();
          const client = sdk.createClient("us-east-1");
          try {
            await client.send(sdk.createListFoundationModelsCommand());
          } finally {
            client.destroy();
          }
        },
      );
      return requests[0]?.authorization ?? "";
    };

    await withAwsServer(first.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await expect(resolveViaControlPlane()).resolves.toMatch(
        /^AWS4-HMAC-SHA256 Credential=TEST_FIRST\//,
      );
    });
    await withAwsServer(second.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await expect(resolveViaControlPlane()).resolves.toMatch(
        /^AWS4-HMAC-SHA256 Credential=TEST_SECOND\//,
      );
    });
  });

  it("does not retry or hit IMDS when AWS_EC2_METADATA_DISABLED is enabled", async () => {
    await setupEmptyAwsEnv("bedrock-imds-disabled-");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    const { state, handler } = createImdsV2Server();
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await expect(hasAwsCredentials()).resolves.toBe(false);
      expect(state.tokenRequests).toBe(0);
      expect(state.credentialRequests).toBe(0);
    });
  });

  it("preserves per-operation refresh for credential_process profiles without Expiration", async () => {
    const dir = tempDirs.make("bedrock-credential-process-");
    const credentialsFile = path.join(dir, "credentials");
    const configFile = path.join(dir, "config");
    const stateFile = path.join(dir, "process-creds.json");
    const helperScript = path.join(dir, "emit-creds.cjs");
    await Promise.all([
      writeFile(credentialsFile, ""),
      writeFile(
        helperScript,
        `const fs = require("node:fs"); process.stdout.write(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));`,
      ),
      writeFile(
        configFile,
        `[profile dynamic]\ncredential_process = "${process.execPath.replaceAll("\\", "/")}" "${helperScript.replaceAll("\\", "/")}"\n`,
      ),
      writeFile(
        stateFile,
        JSON.stringify({
          Version: 1,
          AccessKeyId: "TEST_PROC_A",
          SecretAccessKey: "synthetic-secret-a",
        }),
      ),
    ]);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "dynamic");
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");

    await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
      const { provider } = await createBedrockEmbeddingProvider({
        config: {},
        model: "",
        remote: { baseUrl },
      });
      await expect(provider.embed("first")).resolves.toEqual([0.6, 0.8]);
      await writeFile(
        stateFile,
        JSON.stringify({
          Version: 1,
          AccessKeyId: "TEST_PROC_B",
          SecretAccessKey: "synthetic-secret-b",
        }),
      );
      await expect(provider.embed("second")).resolves.toEqual([0.6, 0.8]);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_PROC_A\//);
      expect(requests[1]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_PROC_B\//);
    });
  });

  it("does not persist IMDS fallback credentials when a credential_process profile temporarily fails", async () => {
    const dir = tempDirs.make("bedrock-credential-process-fallback-");
    const credentialsFile = path.join(dir, "credentials");
    const configFile = path.join(dir, "config");
    const stateFile = path.join(dir, "process-creds.json");
    const helperScript = path.join(dir, "emit-creds.cjs");
    await Promise.all([
      writeFile(credentialsFile, ""),
      writeFile(
        helperScript,
        `const fs = require("node:fs"); process.stdout.write(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));`,
      ),
      writeFile(
        configFile,
        `[profile "dynamic-fallback"] # inline comment\ncredential_process = "${process.execPath.replaceAll("\\", "/")}" "${helperScript.replaceAll("\\", "/")}"\n`,
      ),
      writeFile(stateFile, "not-json"),
    ]);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "dynamic-fallback");
    vi.stubEnv("AWS_REGION", "us-east-1");

    const { state, handler } = createImdsV2Server({ generation: "IMDS" });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const { provider } = await createBedrockEmbeddingProvider({
          config: {},
          model: "",
          remote: { baseUrl },
        });
        await expect(provider.embed("first")).resolves.toEqual([0.6, 0.8]);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_IMDS\//);
        expect(state.credentialRequests).toBe(1);

        await writeFile(
          stateFile,
          JSON.stringify({
            Version: 1,
            AccessKeyId: "TEST_PROC_RECOVERED",
            SecretAccessKey: "synthetic-secret-recovered",
          }),
        );
        await expect(provider.embed("second")).resolves.toEqual([0.6, 0.8]);
        expect(requests).toHaveLength(2);
        expect(requests[1]?.authorization).toMatch(
          /^AWS4-HMAC-SHA256 Credential=TEST_PROC_RECOVERED\//,
        );
        expect(state.credentialRequests).toBe(1);
      });
    });
  });

  it("separates in-flight retry budgets when probe and runtime callers run concurrently", async () => {
    await setupEmptyAwsEnv("bedrock-imds-budget-split-");
    const { state, handler } = createImdsV2Server({ failTokenAttempts: 6 });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const probePromise = hasAwsCredentials();
        const runtimePromise = streamSimpleBedrock(
          bedrockModel({ baseUrl, reasoning: false }),
          userContext(),
        ).result();
        const [probeOk, runtimeResult] = await Promise.all([probePromise, runtimePromise]);
        expect(probeOk).toBe(false);
        expect(runtimeResult.stopReason).toBe("stop");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
        expect(state.tokenRequests).toBe(7);
        expect(state.credentialRequests).toBe(1);
      });
    });
  });

  it("fails immediately without retrying terminal MFA and malformed credential_process profile errors including quoted headers", async () => {
    const dir = tempDirs.make("bedrock-terminal-profile-");
    const credentialsFile = path.join(dir, "credentials");
    const configFile = path.join(dir, "config");
    const countFile = path.join(dir, "broken-proc-count.txt");
    const brokenScript = path.join(dir, "broken-proc.cjs");
    const brokenCommand = `"${process.execPath.replaceAll("\\", "/")}" "${brokenScript.replaceAll("\\", "/")}"`;
    await Promise.all([
      writeFile(
        credentialsFile,
        "[source]\naws_access_key_id = TEST_SOURCE\naws_secret_access_key = synthetic-secret\n",
      ),
      writeFile(
        brokenScript,
        `const fs = require("node:fs"); const p = ${JSON.stringify(countFile)}; const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0; fs.writeFileSync(p, String(n + 1)); process.stdout.write("not-json");`,
      ),
      writeFile(
        configFile,
        [
          "[profile mfa]",
          "role_arn = arn:aws:iam::123456789012:role/mfa-role",
          "source_profile = source",
          "mfa_serial = arn:aws:iam::123456789012:mfa/user",
          "",
          "[profile broken-proc]",
          `credential_process = ${brokenCommand}`,
          "",
          '[profile "quoted-broken"] # inline comment',
          `credential_process = ${brokenCommand} # trailing comment`,
          "",
          "[profile 'single-quoted'] ; inline comment",
          `credential_process = ${brokenCommand} ; trailing comment`,
          "",
        ].join("\n"),
      ),
    ]);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    const { state, handler } = createImdsV2Server({ failAllTokenRequests: true });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      vi.stubEnv("AWS_PROFILE", "mfa");
      const mfaResult = await streamSimpleBedrock(
        bedrockModel({ baseUrl: "http://127.0.0.1:1", reasoning: false }),
        userContext(),
      ).result();
      expect(mfaResult.stopReason).toBe("error");
      expect(mfaResult.errorMessage).toContain("multi-factor authentication");
      expect(state.tokenRequests).toBe(0);

      for (const [index, profile] of ["broken-proc", "quoted-broken", "single-quoted"].entries()) {
        await writeFile(countFile, "0");
        vi.stubEnv("AWS_PROFILE", profile);
        const brokenProcResult = await streamSimpleBedrock(
          bedrockModel({ baseUrl: "http://127.0.0.1:1", reasoning: false }),
          userContext(),
        ).result();
        expect(brokenProcResult.stopReason).toBe("error");
        expect(brokenProcResult.errorMessage).toContain(
          "Could not load credentials from any providers",
        );
        expect(state.tokenRequests).toBe(index + 1);
        expect(Number(await readFile(countFile, "utf8"))).toBeLessThanOrEqual(2);
      }
    });
  });

  it("coalesces concurrent embedding batch container lookups while keeping token-file-backed container credentials out of the shared cache", async () => {
    const dir = tempDirs.make("bedrock-container-token-file-");
    const credentialsFile = path.join(dir, "credentials");
    const configFile = path.join(dir, "config");
    const tokenFileA = path.join(dir, "token-a");
    const tokenFileB = path.join(dir, "token-b");
    await Promise.all([
      writeFile(credentialsFile, ""),
      writeFile(configFile, ""),
      writeFile(tokenFileA, "container-token-role-a"),
      writeFile(tokenFileB, "container-token-role-c"),
    ]);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", tokenFileA);

    let containerRequests = 0;
    const roleByToken: Record<string, string> = {
      "container-token-role-a": "TEST_CONTAINER_A",
      "container-token-role-b": "TEST_CONTAINER_B",
      "container-token-role-c": "TEST_CONTAINER_C",
    };
    const containerHandler: RequestListener = (req, res) => {
      containerRequests += 1;
      const token =
        typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
      const accessKeyId = roleByToken[token];
      if (!accessKeyId) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          AccessKeyId: accessKeyId,
          SecretAccessKey: `synthetic-secret-${accessKeyId}`,
          Token: `synthetic-session-${accessKeyId}`,
          Expiration: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    };

    await withAwsServer(containerHandler, "AWS_CONTAINER_CREDENTIALS_FULL_URI", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const { provider } = await createBedrockEmbeddingProvider({
          config: {},
          model: "",
          remote: { baseUrl },
        });
        const inputs = Array.from({ length: 20 }, (_, i) => `chunk ${i}`);
        await expect(provider.embedBatch(inputs)).resolves.toEqual(inputs.map(() => [0.6, 0.8]));
        expect(containerRequests).toBe(1);
        expect(requests).toHaveLength(20);
        for (const req of requests) {
          expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_CONTAINER_A\//);
        }

        requests.length = 0;
        await writeFile(tokenFileA, "container-token-role-b");
        await expect(provider.embedBatch(inputs)).resolves.toEqual(inputs.map(() => [0.6, 0.8]));
        expect(containerRequests).toBe(2);
        expect(requests).toHaveLength(20);
        for (const req of requests) {
          expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_CONTAINER_B\//);
        }

        requests.length = 0;
        vi.stubEnv("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", tokenFileB);
        await expect(provider.embed("role-c")).resolves.toEqual([0.6, 0.8]);
        expect(containerRequests).toBe(3);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.authorization).toMatch(
          /^AWS4-HMAC-SHA256 Credential=TEST_CONTAINER_C\//,
        );
      });
    });
  });

  it("preserves usable short-lived non-EC2 credentials during signing when credential_process becomes temporarily unavailable", async () => {
    const dir = tempDirs.make("bedrock-short-lived-proc-");
    const credentialsFile = path.join(dir, "credentials");
    const configFile = path.join(dir, "config");
    const flagFile = path.join(dir, "proc-used.txt");
    const helperScript = path.join(dir, "short-lived-proc.cjs");
    await Promise.all([
      writeFile(credentialsFile, ""),
      writeFile(
        helperScript,
        [
          'const fs = require("node:fs");',
          `const flag = ${JSON.stringify(flagFile)};`,
          "if (fs.existsSync(flag)) { process.exit(1); }",
          'fs.writeFileSync(flag, "used");',
          "process.stdout.write(JSON.stringify({",
          "  Version: 1,",
          '  AccessKeyId: "TEST_SHORT_LIVED",',
          '  SecretAccessKey: "synthetic-secret-short",',
          '  SessionToken: "synthetic-session-short",',
          "  Expiration: new Date(Date.now() + 120_000).toISOString(),",
          "}));",
        ].join("\n"),
      ),
      writeFile(
        configFile,
        `[profile short-lived]\ncredential_process = "${process.execPath.replaceAll("\\", "/")}" "${helperScript.replaceAll("\\", "/")}"\n`,
      ),
    ]);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "short-lived");
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");

    await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
      const result = await streamSimpleBedrock(
        bedrockModel({ baseUrl, reasoning: false }),
        userContext(),
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(result.content).toEqual([{ type: "text", text: "ok" }]);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_SHORT_LIVED\//);
      expect(requests[0]?.securityToken).toBe("synthetic-session-short");
    });
  });

  it("recovers cold embedding setup within the same probe when the first IMDS token response is truncated", async () => {
    await setupEmptyAwsEnv("bedrock-imds-truncated-cold-setup-");
    const { state, handler } = createImdsV2Server({
      truncateTokenAttempts: 1,
      generation: "PROBE_RECOVERED",
    });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const result = await bedrockMemoryEmbeddingProviderAdapter.create({
          config: {},
          agentDir: tempDirs.make("bedrock-agent-"),
          model: "",
          remote: { baseUrl },
        });
        expect(result.provider?.id).toBe("bedrock");
        await expect(result.provider?.embed("cold truncated recovery")).resolves.toEqual([
          0.6, 0.8,
        ]);
        expect(state.tokenRequests).toBe(2);
        expect(state.credentialRequests).toBe(1);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.authorization).toMatch(
          /^AWS4-HMAC-SHA256 Credential=TEST_PROBE_RECOVERED\//,
        );
      });
    });
  });

  it("settles truncated HTTP 200 IMDS responses on deadline, clears shared in-flight state, and lets subsequent or concurrent requests recover", async () => {
    await setupEmptyAwsEnv("bedrock-imds-truncated-probe-");
    const first = createImdsV2Server({ truncateAllTokenRequests: true });
    await withAwsServer(first.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        await expect(hasAwsCredentials()).resolves.toBe(false);
        expect(first.state.tokenRequests).toBe(2);

        first.state.truncateAllTokenRequests = false;
        const recoveredTurn = await streamSimpleBedrock(
          bedrockModel({ baseUrl, reasoning: false }),
          userContext(),
        ).result();
        expect(recoveredTurn.stopReason).toBe("stop");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_A\//);
        expect(first.state.credentialRequests).toBe(1);
      });
    });

    await setupEmptyAwsEnv("bedrock-imds-truncated-concurrent-");
    const second = createImdsV2Server({ truncateTokenAttempts: 1, generation: "RECOVERED" });
    await withAwsServer(second.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const streamModel = bedrockModel({ baseUrl, reasoning: false });
        const [turnOne, turnTwo] = await Promise.all([
          streamSimpleBedrock(streamModel, userContext()).result(),
          streamSimpleBedrock(streamModel, userContext()).result(),
        ]);
        expect(turnOne.stopReason).toBe("stop");
        expect(turnTwo.stopReason).toBe("stop");
        expect(second.state.tokenRequests).toBe(2);
        expect(second.state.credentialRequests).toBe(1);
        expect(requests).toHaveLength(2);
        for (const req of requests) {
          expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_RECOVERED\//);
        }
      });
    });
  });

  it("does not retry permanent HTTP 404 role absence when IMDSv2 token exchange succeeds", async () => {
    await setupEmptyAwsEnv("bedrock-imds-no-role-");
    const { state, handler } = createImdsV2Server({ roleListNotFound: true });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      const runtimeResult = await streamSimpleBedrock(
        bedrockModel({ baseUrl: "http://127.0.0.1:1", reasoning: false }),
        userContext(),
      ).result();
      expect(runtimeResult.stopReason).toBe("error");
      expect(runtimeResult.errorMessage).toContain("Could not load credentials from any providers");
      expect(state.tokenRequests).toBe(1);
      expect(state.roleListRequests).toBe(1);
      expect(state.imdsV1RejectedRequests).toBe(0);

      await expect(hasAwsCredentials()).resolves.toBe(false);
      expect(state.tokenRequests).toBe(2);
      expect(state.roleListRequests).toBe(2);
      expect(state.imdsV1RejectedRequests).toBe(0);
    });
  });

  it.each([
    ["with IMDS disabled", true],
    ["with IMDS enabled", false],
  ] as const)(
    "lets independent chat clients recover when an earlier credential_process helper stalls (%s)",
    async (_label, imdsDisabled) => {
      const dir = tempDirs.make("bedrock-stalled-proc-");
      const credentialsFile = path.join(dir, "credentials");
      const configFile = path.join(dir, "config");
      const startedFile = path.join(dir, "started.txt");
      const releaseFile = path.join(dir, "release.txt");
      const helperScript = path.join(dir, "stalling-proc.cjs");
      await Promise.all([
        writeFile(credentialsFile, ""),
        writeFile(
          helperScript,
          [
            'const fs = require("node:fs");',
            `const started = ${JSON.stringify(startedFile)};`,
            `const release = ${JSON.stringify(releaseFile)};`,
            "const emit = (key) => process.stdout.write(JSON.stringify({",
            "  Version: 1,",
            "  AccessKeyId: key,",
            '  SecretAccessKey: "synthetic-secret",',
            '  SessionToken: "synthetic-session",',
            "  Expiration: new Date(Date.now() + 300_000).toISOString(),",
            "}));",
            "let isFirst = false;",
            "try {",
            '  fs.writeFileSync(started, "1", { flag: "wx" });',
            "  isFirst = true;",
            "} catch {}",
            "if (!isFirst) {",
            '  emit("TEST_RECOVERED");',
            "  process.exit(0);",
            "}",
            "const timer = setInterval(() => {",
            "  if (fs.existsSync(release)) {",
            "    clearInterval(timer);",
            '    emit("TEST_STALLED_RELEASED");',
            "    process.exit(0);",
            "  }",
            "}, 25);",
          ].join("\n"),
        ),
        writeFile(
          configFile,
          `[profile work]\ncredential_process = "${process.execPath.replaceAll("\\", "/")}" "${helperScript.replaceAll("\\", "/")}"\n`,
        ),
      ]);
      useAwsFiles(credentialsFile, configFile);
      vi.stubEnv("AWS_PROFILE", "work");
      vi.stubEnv("AWS_REGION", "us-east-1");
      if (imdsDisabled) {
        vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
      }

      const imds = createImdsV2Server();
      await withAwsServer(imds.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
        await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
          const stalledTurn = streamSimpleBedrock(
            bedrockModel({ baseUrl, reasoning: false }),
            userContext(),
          ).result();

          try {
            await vi.waitFor(
              async () => {
                await expect(readFile(startedFile, "utf8")).resolves.toBe("1");
              },
              { timeout: 5_000, interval: 25 },
            );

            const freshTurn = await streamSimpleBedrock(
              bedrockModel({ baseUrl, reasoning: false }),
              userContext(),
            ).result();
            expect(freshTurn.stopReason).toBe("stop");
            expect(requests).toHaveLength(1);
            expect(requests[0]?.authorization).toMatch(
              /^AWS4-HMAC-SHA256 Credential=TEST_RECOVERED\//,
            );
            expect(imds.state.tokenRequests).toBe(0);
          } finally {
            await writeFile(releaseFile, "go");
            await stalledTurn;
          }
        });
      });
    },
  );

  it("coalesces concurrent embedding batch credential_process lookups with IMDS enabled without persisting across operations", async () => {
    const dir = tempDirs.make("bedrock-embed-proc-batch-");
    const credentialsFile = path.join(dir, "credentials");
    const configFile = path.join(dir, "config");
    const countFile = path.join(dir, "count.txt");
    const stateFile = path.join(dir, "key.txt");
    const helperScript = path.join(dir, "batch-proc.cjs");
    await Promise.all([
      writeFile(credentialsFile, ""),
      writeFile(countFile, "0"),
      writeFile(stateFile, "TEST_BATCH_A"),
      writeFile(
        helperScript,
        [
          'const fs = require("node:fs");',
          `const countPath = ${JSON.stringify(countFile)};`,
          `const statePath = ${JSON.stringify(stateFile)};`,
          'const next = Number(fs.readFileSync(countPath, "utf8")) + 1;',
          "fs.writeFileSync(countPath, String(next));",
          'const key = fs.readFileSync(statePath, "utf8").trim();',
          "setTimeout(() => {",
          "  process.stdout.write(JSON.stringify({",
          "    Version: 1,",
          "    AccessKeyId: key,",
          '    SecretAccessKey: "synthetic-secret",',
          "  }));",
          "}, 40);",
        ].join("\n"),
      ),
      writeFile(
        configFile,
        `[profile embed-work]\ncredential_process = "${process.execPath.replaceAll("\\", "/")}" "${helperScript.replaceAll("\\", "/")}"\n`,
      ),
    ]);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "embed-work");
    vi.stubEnv("AWS_REGION", "us-east-1");

    const imds = createImdsV2Server();
    await withAwsServer(imds.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const { provider } = await createBedrockEmbeddingProvider({
          config: {},
          model: "",
          remote: { baseUrl },
        });
        const inputs = Array.from({ length: 20 }, (_, i) => `chunk ${i}`);
        await expect(provider.embedBatch(inputs)).resolves.toEqual(inputs.map(() => [0.6, 0.8]));
        expect(Number(await readFile(countFile, "utf8"))).toBe(1);
        expect(requests).toHaveLength(20);
        for (const req of requests) {
          expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_BATCH_A\//);
        }

        requests.length = 0;
        await writeFile(stateFile, "TEST_BATCH_B");
        await expect(provider.embedBatch(inputs)).resolves.toEqual(inputs.map(() => [0.6, 0.8]));
        expect(Number(await readFile(countFile, "utf8"))).toBe(2);
        expect(requests).toHaveLength(20);
        for (const req of requests) {
          expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_BATCH_B\//);
        }
        expect(imds.state.tokenRequests).toBe(0);
      });
    });
  });

  it("runs injected probe loaders through the same bypass policy as production probes", async () => {
    await setupEmptyAwsEnv("bedrock-loader-policy-");
    vi.stubEnv("AWS_CONTAINER_CREDENTIALS_FULL_URI", "http://127.0.0.1:1/creds");
    const observedInits: Array<Record<string, unknown>> = [];
    const loader = vi.fn(async () => {
      return ((init?: Record<string, unknown>) => {
        observedInits.push(init ?? {});
        return async () => ({
          accessKeyId: "TEST_CONTAINER_PROBE",
          secretAccessKey: "synthetic-secret",
        });
      }) as unknown as typeof defaultProvider;
    });

    await expect(hasAwsCredentials({}, loader)).resolves.toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(observedInits).toEqual([{ timeout: 1_000, maxRetries: 0, ignoreCache: true }]);
  });

  it.each(["stream", "embedding", "control-plane"] as const)(
    "stops IMDS credential retries during backoff when %s is canceled and lets subsequent requests recover",
    async (surface) => {
      await setupEmptyAwsEnv(`bedrock-cancel-backoff-${surface}-`);
      const controller = new AbortController();
      const reason = new Error(`cancelled ${surface} during IMDS backoff`);
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      const { state, handler } = createImdsV2Server({
        failTokenAttempts: 1,
        generation: "AFTER_CANCEL",
        onImdsV1Rejected: () => {
          if (state.imdsV1RejectedRequests === 1) {
            abortTimer = setTimeout(() => controller.abort(reason), 25);
          }
        },
      });
      await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
        await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
          try {
            if (surface === "stream") {
              const result = await streamSimpleBedrock(
                bedrockModel({ baseUrl, reasoning: false }),
                userContext(),
                { signal: controller.signal },
              ).result();
              expect(result.stopReason).toBe("aborted");
            } else if (surface === "embedding") {
              const { provider } = await createBedrockEmbeddingProvider({
                config: {},
                model: "",
                remote: { baseUrl },
              });
              await expect(
                provider.embedBatch(["chunk 1", "chunk 2", "chunk 3"], {
                  signal: controller.signal,
                }),
              ).rejects.toBe(reason);
            } else {
              const controlRequests: CapturedBedrockHttpRequest[] = [];
              await withAwsServer(
                createBedrockControlPlaneHandler(controlRequests),
                "AWS_ENDPOINT_URL_BEDROCK",
                async () => {
                  const sdk = await loadBedrockControlPlaneSdk();
                  const client = sdk.createClient("us-east-1", controller.signal);
                  try {
                    await expect(
                      runBedrockControlPlaneRequest({
                        operation: "Bedrock ListFoundationModels",
                        signal: controller.signal,
                        send: (options) =>
                          client.send(sdk.createListFoundationModelsCommand(), options),
                      }),
                    ).rejects.toBe(reason);
                  } finally {
                    client.destroy();
                  }
                  expect(controlRequests).toHaveLength(0);
                },
              );
            }

            await new Promise<void>((resolve) => {
              setTimeout(resolve, 240);
            });
            expect(state.tokenRequests).toBe(1);
            expect(state.imdsV1RejectedRequests).toBe(1);
            expect(state.credentialRequests).toBe(0);
            expect(requests).toHaveLength(0);

            const recovered = await streamSimpleBedrock(
              bedrockModel({ baseUrl, reasoning: false }),
              userContext(),
            ).result();
            expect(recovered.stopReason).toBe("stop");
            expect(state.tokenRequests).toBe(2);
            expect(state.credentialRequests).toBe(1);
            expect(requests).toHaveLength(1);
            expect(requests[0]?.authorization).toMatch(
              /^AWS4-HMAC-SHA256 Credential=TEST_AFTER_CANCEL\//,
            );
          } finally {
            if (abortTimer !== undefined) {
              clearTimeout(abortTimer);
            }
          }
        });
      });
    },
  );

  it("keeps shared EC2 IMDS recovery alive for a live peer when another caller cancels during backoff", async () => {
    await setupEmptyAwsEnv("bedrock-cancel-shared-peer-");
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const reason = new Error("peer A cancelled during IMDS backoff");
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const { state, handler } = createImdsV2Server({
      failTokenAttempts: 1,
      tokenDelayMs: 60,
      generation: "PEER_ALIVE",
      onImdsV1Rejected: () => {
        if (state.imdsV1RejectedRequests === 1) {
          abortTimer = setTimeout(() => controllerA.abort(reason), 25);
        }
      },
    });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const streamModel = bedrockModel({ baseUrl, reasoning: false });
        try {
          const turnA = streamSimpleBedrock(streamModel, userContext(), {
            signal: controllerA.signal,
          }).result();
          const turnB = streamSimpleBedrock(streamModel, userContext(), {
            signal: controllerB.signal,
          }).result();

          const resultA = await turnA;
          expect(resultA.stopReason).toBe("aborted");
          expect(state.tokenRequests).toBe(1);

          const resultB = await turnB;
          expect(resultB.stopReason).toBe("stop");
          expect(state.tokenRequests).toBe(2);
          expect(state.credentialRequests).toBe(1);
          expect(requests).toHaveLength(1);
          expect(requests[0]?.authorization).toMatch(
            /^AWS4-HMAC-SHA256 Credential=TEST_PEER_ALIVE\//,
          );
        } finally {
          if (abortTimer !== undefined) {
            clearTimeout(abortTimer);
          }
        }
      });
    });
  });

  it("preserves live concurrent embedding work when another embedding batch on the same provider cancels", async () => {
    await setupEmptyAwsEnv("bedrock-cancel-embed-peer-");
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const reason = new Error("batch A cancelled during IMDS backoff");
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const { state, handler } = createImdsV2Server({
      failTokenAttempts: 1,
      tokenDelayMs: 60,
      generation: "EMBED_PEER",
      onImdsV1Rejected: () => {
        if (state.imdsV1RejectedRequests === 1) {
          abortTimer = setTimeout(() => controllerA.abort(reason), 25);
        }
      },
    });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const { provider } = await createBedrockEmbeddingProvider({
          config: {},
          model: "",
          remote: { baseUrl },
        });
        try {
          const canceledBatch = provider.embedBatch(["a", "b", "c"], {
            signal: controllerA.signal,
          });
          const liveEmbed = provider.embed("live", { signal: controllerB.signal });

          await expect(canceledBatch).rejects.toBe(reason);
          expect(state.tokenRequests).toBe(1);

          await expect(liveEmbed).resolves.toEqual([0.6, 0.8]);
          expect(state.tokenRequests).toBe(2);
          expect(state.credentialRequests).toBe(1);
          expect(requests).toHaveLength(1);
          expect(requests[0]?.authorization).toMatch(
            /^AWS4-HMAC-SHA256 Credential=TEST_EMBED_PEER\//,
          );
        } finally {
          if (abortTimer !== undefined) {
            clearTimeout(abortTimer);
          }
        }
      });
    });
  });

  it("preserves the AWS SDK conflicting-source console.warn when AWS_PROFILE and static env keys are both set", async () => {
    const { credentialsFile, configFile } = await awsFiles(
      "bedrock-conflicting-source-warn-",
      "[conflict]\naws_access_key_id = TEST_PROFILE_WINS\naws_secret_access_key = synthetic-profile-secret\n",
    );
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "conflict");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "TEST_ENV_IGNORED");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-env-secret");
    vi.stubEnv("AWS_REGION", "us-east-1");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
      const result = await streamSimpleBedrock(
        bedrockModel({ baseUrl, reasoning: false }),
        userContext(),
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=TEST_PROFILE_WINS\//,
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Multiple credential sources detected"),
      );
    });
  });

  it("preserves non-EC2 container probe single-attempt limits while keeping runtime SDK retries", async () => {
    await setupEmptyAwsEnv("bedrock-container-probe-limit-");
    let containerRequests = 0;
    let failAll = true;
    let failCount = 0;
    const containerHandler: RequestListener = (_req, res) => {
      containerRequests += 1;
      if (failAll || containerRequests <= failCount) {
        res.writeHead(500);
        res.end("Internal Server Error");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          AccessKeyId: "TEST_CONTAINER_RETRY",
          SecretAccessKey: "synthetic-container-secret",
          Token: "synthetic-container-token",
          Expiration: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    };

    await withAwsServer(containerHandler, "AWS_CONTAINER_CREDENTIALS_FULL_URI", async () => {
      await expect(hasAwsCredentials()).resolves.toBe(false);
      expect(containerRequests).toBe(2);

      containerRequests = 0;
      failAll = false;
      failCount = 1;
      await withBedrockRuntimeHttp2Server(async (baseUrl, requests) => {
        const result = await streamSimpleBedrock(
          bedrockModel({ baseUrl, reasoning: false }),
          userContext(),
        ).result();
        expect(result.stopReason).toBe("stop");
        expect(containerRequests).toBe(2);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.authorization).toMatch(
          /^AWS4-HMAC-SHA256 Credential=TEST_CONTAINER_RETRY\//,
        );
      });
    });
  });

  it.each([
    ["with IMDS disabled", true],
    ["with IMDS enabled", false],
  ] as const)(
    "shares one cold credential_process lookup across concurrent strict discovery operations on one SDK client (%s)",
    async (_label, imdsDisabled) => {
      const dir = tempDirs.make("bedrock-discovery-inflight-");
      const credentialsFile = path.join(dir, "credentials");
      const configFile = path.join(dir, "config");
      const usedFile = path.join(dir, "used.txt");
      const helperScript = path.join(dir, "one-shot-proc.cjs");
      await Promise.all([
        writeFile(credentialsFile, ""),
        writeFile(
          helperScript,
          [
            'const fs = require("node:fs");',
            `const used = ${JSON.stringify(usedFile)};`,
            "try {",
            '  fs.writeFileSync(used, "1", { flag: "wx" });',
            "} catch {",
            "  process.exit(1);",
            "}",
            "setTimeout(() => {",
            "  process.stdout.write(JSON.stringify({",
            "    Version: 1,",
            '    AccessKeyId: "TEST_DISCOVERY_ONCE",',
            '    SecretAccessKey: "synthetic-discovery-secret",',
            '    SessionToken: "synthetic-discovery-token",',
            "    Expiration: new Date(Date.now() + 120_000).toISOString(),",
            "  }));",
            "}, 40);",
          ].join("\n"),
        ),
        writeFile(
          configFile,
          `[profile work]\ncredential_process = "${process.execPath.replaceAll("\\", "/")}" "${helperScript.replaceAll("\\", "/")}"\n`,
        ),
      ]);
      useAwsFiles(credentialsFile, configFile);
      vi.stubEnv("AWS_PROFILE", "work");
      vi.stubEnv("AWS_REGION", "us-east-1");
      if (imdsDisabled) {
        vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
      }

      const controlRequests: CapturedBedrockHttpRequest[] = [];
      const discoveryHandler: RequestListener = (req, res) => {
        controlRequests.push({
          method: req.method ?? "",
          path: req.url ?? "",
          authorization:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          securityToken:
            typeof req.headers["x-amz-security-token"] === "string"
              ? req.headers["x-amz-security-token"]
              : undefined,
        });
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        if ((req.url ?? "").startsWith("/inference-profiles")) {
          res.end(
            JSON.stringify({
              inferenceProfileSummaries: [
                {
                  inferenceProfileId: "us.anthropic.claude-sonnet-4-6-v1",
                  inferenceProfileName: "US Claude Sonnet",
                  status: "ACTIVE",
                  type: "SYSTEM_DEFINED",
                  models: [
                    {
                      modelArn:
                        "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6-v1",
                    },
                  ],
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            modelSummaries: [
              {
                modelId: "anthropic.claude-sonnet-4-6-v1",
                modelName: "Claude Sonnet",
                providerName: "Anthropic",
                responseStreamingSupported: true,
                inputModalities: ["TEXT"],
                outputModalities: ["TEXT"],
                inferenceTypesSupported: ["ON_DEMAND"],
                modelLifecycle: { status: "ACTIVE" },
              },
            ],
          }),
        );
      };

      const imds = createImdsV2Server();
      await withAwsServer(imds.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
        await withAwsServer(discoveryHandler, "AWS_ENDPOINT_URL_BEDROCK", async () => {
          const models = await discoverBedrockModels({
            region: "us-east-1",
            discoveryMode: "strict",
            config: { refreshInterval: 0 },
          });
          expect(models.map((entry) => entry.id)).toEqual([
            "anthropic.claude-sonnet-4-6-v1",
            "us.anthropic.claude-sonnet-4-6-v1",
          ]);
          expect(controlRequests.map((req) => req.path).toSorted()).toEqual([
            "/foundation-models",
            "/inference-profiles",
          ]);
          for (const req of controlRequests) {
            expect(req.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_DISCOVERY_ONCE\//);
          }
          expect(imds.state.tokenRequests).toBe(0);
        });
      });
    },
  );
});
