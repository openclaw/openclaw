import { writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import path from "node:path";
import { BedrockClient } from "@aws-sdk/client-bedrock";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      // Prime the actual SDK's file cache, independently of OpenClaw's refresh helper.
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
    tokenDelayMs: number;
    generation: string;
    expirationMs: number;
    tokenRequests: number;
    credentialRequests: number;
  };

  function createImdsV2Server(initial: Partial<ImdsV2State> = {}) {
    const state: ImdsV2State = {
      failTokenAttempts: 0,
      failAllTokenRequests: false,
      tokenDelayMs: 0,
      generation: "A",
      expirationMs: Date.now() + 3_600_000,
      tokenRequests: 0,
      credentialRequests: 0,
      ...initial,
    };
    const handler: RequestListener = (req, res) => {
      if (req.method === "PUT" && req.url === "/latest/api/token") {
        state.tokenRequests += 1;
        const respond = () => {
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
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/") {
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
    "recovers from transient IMDSv2 token PUT failure on %s",
    async (surface) => {
      await setupEmptyAwsEnv(`bedrock-imds-retry-${surface}-`);
      const { state, handler } = createImdsV2Server({ failTokenAttempts: 1 });
      await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
        if (surface === "probe") {
          await expect(hasAwsCredentials()).resolves.toBe(true);
        } else if (surface === "embedding") {
          const { resolved, settled } = captureEmbeddingCredentials();
          const { provider } = await createBedrockEmbeddingProvider({ config: {}, model: "" });
          await expect(provider.embed("memory")).resolves.toEqual([1, 0]);
          await settled();
          expect(resolved).toEqual(["TEST_A"]);
        } else if (surface === "discovery") {
          const resolved: string[] = [];
          const pending: Promise<void>[] = [];
          vi.spyOn(BedrockClient.prototype, "send").mockImplementation(function (
            this: BedrockClient,
          ) {
            pending.push(
              this.config.credentials().then((credentials) => {
                resolved.push(credentials.accessKeyId);
              }),
            );
            return { $metadata: {}, modelSummaries: [] };
          });
          const sdk = await loadBedrockControlPlaneSdk();
          const client = sdk.createClient("us-east-1");
          try {
            await client.send(sdk.createListFoundationModelsCommand());
          } finally {
            client.destroy();
          }
          await Promise.all(pending);
          expect(resolved).toEqual(["TEST_A"]);
        } else {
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
            return { $metadata: {}, stream: streamEvents([stopEvent]) };
          });
          const result = await streamSimpleBedrock(model, userContext()).result();
          expect(result.stopReason).toBe("stop");
          await Promise.all(pending);
          expect(resolved).toEqual(["TEST_A"]);
        }
        expect(state.tokenRequests).toBeGreaterThanOrEqual(2);
        expect(state.credentialRequests).toBe(1);
      });
    },
  );

  it("shares IMDS credentials across turns and serves still-valid cached credentials when pre-expiry refresh fails", async () => {
    await setupEmptyAwsEnv("bedrock-imds-shared-");
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const { state, handler } = createImdsV2Server({
      generation: "A",
      expirationMs: now + 3_600_000,
    });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      const resolved: string[] = [];
      const pending: Promise<void>[] = [];
      const runtimeSendSpy = vi
        .spyOn(BedrockRuntimeClient.prototype, "send")
        .mockImplementation(function (this: BedrockRuntimeClient) {
          pending.push(
            this.config.credentials().then((credentials) => {
              resolved.push(credentials.accessKeyId);
            }),
          );
          return {
            $metadata: {},
            body: new TextEncoder().encode('{"embedding":[1,0]}'),
            stream: streamEvents([stopEvent]),
          };
        });
      vi.spyOn(BedrockClient.prototype, "send").mockImplementation(function (this: BedrockClient) {
        pending.push(
          this.config.credentials().then((credentials) => {
            resolved.push(credentials.accessKeyId);
          }),
        );
        return { $metadata: {}, modelSummaries: [] };
      });

      const [firstTurn, secondTurn, probeResult] = await Promise.all([
        streamSimpleBedrock(model, userContext()).result(),
        streamSimpleBedrock(model, userContext()).result(),
        hasAwsCredentials(),
      ]);
      expect(firstTurn.stopReason).toBe("stop");
      expect(secondTurn.stopReason).toBe("stop");
      expect(probeResult).toBe(true);

      const sdk = await loadBedrockControlPlaneSdk();
      const controlClient = sdk.createClient("us-east-1");
      try {
        await controlClient.send(sdk.createListFoundationModelsCommand());
      } finally {
        controlClient.destroy();
      }
      const { provider } = await createBedrockEmbeddingProvider({ config: {}, model: "" });
      await expect(provider.embed("first")).resolves.toEqual([1, 0]);
      await expect(provider.embed("second")).resolves.toEqual([1, 0]);
      await Promise.all(pending);

      expect(state.credentialRequests).toBe(1);
      expect(resolved).toEqual(["TEST_A", "TEST_A", "TEST_A", "TEST_A", "TEST_A"]);

      // Enter the pre-expiry refresh window while IMDS is unavailable: serve still-valid TEST_A.
      resolved.length = 0;
      pending.length = 0;
      state.failAllTokenRequests = true;
      dateNowSpy.mockReturnValue(now + 3_600_000 - 120_000);
      const staleTurn = await streamSimpleBedrock(model, userContext()).result();
      expect(staleTurn.stopReason).toBe("stop");
      await Promise.all(pending);
      expect(resolved).toEqual(["TEST_A"]);

      // Once IMDS recovers and credentials expire, refresh to TEST_B.
      resolved.length = 0;
      pending.length = 0;
      state.failAllTokenRequests = false;
      state.generation = "B";
      state.expirationMs = now + 14_400_000;
      dateNowSpy.mockReturnValue(now + 7_200_000);
      const refreshedTurn = await streamSimpleBedrock(model, userContext()).result();
      expect(refreshedTurn.stopReason).toBe("stop");
      await Promise.all(pending);
      expect(resolved).toEqual(["TEST_B"]);
      expect(state.credentialRequests).toBe(2);

      // Once expired and IMDS stays down, fail via real SDK signing instead of reusing expired creds.
      runtimeSendSpy.mockRestore();
      state.failAllTokenRequests = true;
      dateNowSpy.mockReturnValue(now + 20_000_000);
      const expiredTurn = await streamSimpleBedrock(
        bedrockModel({ baseUrl: "http://127.0.0.1:1" }),
        userContext(),
      ).result();
      expect(expiredTurn.stopReason).toBe("error");
      expect(expiredTurn.errorMessage).toContain("Could not load credentials from any providers");
    });
  });

  it("allows embedding setup when IMDSv2 token response exceeds 1s", async () => {
    await setupEmptyAwsEnv("bedrock-imds-slow-probe-");
    const { state, handler } = createImdsV2Server({ tokenDelayMs: 1_150 });
    await withAwsServer(handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      const result = await bedrockMemoryEmbeddingProviderAdapter.create({
        config: {},
        agentDir: tempDirs.make("bedrock-agent-"),
        model: "",
      });
      expect(result.provider?.id).toBe("bedrock");
      expect(state.credentialRequests).toBe(1);
    });
  });

  it("isolates cached IMDS credentials across distinct metadata endpoints", async () => {
    await setupEmptyAwsEnv("bedrock-imds-isolation-");
    const first = createImdsV2Server({ generation: "FIRST" });
    const second = createImdsV2Server({ generation: "SECOND" });
    const resolveViaControlPlane = async () => {
      let resolved = "";
      let pending: Promise<void> | undefined;
      vi.spyOn(BedrockClient.prototype, "send").mockImplementationOnce(function (
        this: BedrockClient,
      ) {
        pending = this.config.credentials().then((credentials) => {
          resolved = credentials.accessKeyId;
        });
        return { $metadata: {}, modelSummaries: [] };
      });
      const sdk = await loadBedrockControlPlaneSdk();
      const client = sdk.createClient("us-east-1");
      try {
        await client.send(sdk.createListFoundationModelsCommand());
      } finally {
        client.destroy();
      }
      await pending;
      return resolved;
    };

    await withAwsServer(first.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await expect(resolveViaControlPlane()).resolves.toBe("TEST_FIRST");
    });
    await withAwsServer(second.handler, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      await expect(resolveViaControlPlane()).resolves.toBe("TEST_SECOND");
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
});
