import { readFile, writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import path from "node:path";
import { BedrockClient } from "@aws-sdk/client-bedrock";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bedrockCredentialDefaultProvider } from "./aws-credential-refresh.js";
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

function metadataCredentials(accessKeyId: string, ttlMs: number) {
  return JSON.stringify({
    Code: "Success",
    AccessKeyId: accessKeyId,
    SecretAccessKey: "synthetic-secret",
    Token: "synthetic-session",
    Expiration: new Date(Date.now() + ttlMs).toISOString(),
  });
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

describe("Bedrock IMDS recovery, SDK contract preservation, and isolation", () => {
  it("retries cold IMDSv2 token failure and shares credentials across probe, embedding, chat, and discovery", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imds-retry-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    let tokenAttempts = 0;
    let tokenlessRejections = 0;
    let credentialFetches = 0;
    const now = Date.now();
    const server: RequestListener = (req, res) => {
      if (req.url === "/latest/api/token" && req.method === "PUT") {
        tokenAttempts += 1;
        if (tokenAttempts === 1) {
          res.statusCode = 503;
          res.end("Service Unavailable");
          return;
        }
        res.end("imds-v2-token");
        return;
      }
      if (req.headers["x-aws-ec2-metadata-token"] !== "imds-v2-token") {
        tokenlessRejections += 1;
        res.statusCode = 401;
        res.end("Unauthorized");
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/") {
        res.end("ec2-bedrock-role");
        return;
      }
      credentialFetches += 1;
      res.end(
        JSON.stringify({
          Code: "Success",
          AccessKeyId: "ASIA_IMDS_SHARED",
          SecretAccessKey: "synthetic-secret",
          Token: "synthetic-session",
          Expiration: new Date(now + 3_600_000).toISOString(),
        }),
      );
    };

    await withAwsServer(server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      expect(await hasAwsCredentials()).toBe(true);
      expect(tokenAttempts).toBe(2);
      expect(tokenlessRejections).toBe(1);
      expect(credentialFetches).toBe(1);

      const resolved: string[] = [];
      const pending: Promise<void>[] = [];
      const capture = async (client: BedrockClient | BedrockRuntimeClient) => {
        resolved.push((await client.config.credentials()).accessKeyId);
      };
      vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(function (
        this: BedrockRuntimeClient,
        command: unknown,
      ) {
        pending.push(capture(this));
        const name = (command as { constructor?: { name?: string } } | null)?.constructor?.name;
        return name === "InvokeModelCommand"
          ? { $metadata: {}, body: new TextEncoder().encode('{"embedding":[1,0]}') }
          : { $metadata: {}, stream: streamEvents([stopEvent]) };
      });
      vi.spyOn(BedrockClient.prototype, "send").mockImplementation(function (this: BedrockClient) {
        pending.push(capture(this));
        return { $metadata: {}, modelSummaries: [] };
      });

      const created = await bedrockMemoryEmbeddingProviderAdapter.create({
        config: {},
        model: "",
        provider: "bedrock",
        fallback: "none",
      });
      expect(await created.provider?.embed("memory")).toEqual([1, 0]);
      expect((await streamSimpleBedrock(model, userContext()).result()).stopReason).toBe("stop");
      const sdk = await loadBedrockControlPlaneSdk();
      const cpClient = sdk.createClient("us-east-1");
      try {
        await cpClient.send(sdk.createListFoundationModelsCommand());
      } finally {
        cpClient.destroy();
      }
      await Promise.all(pending);
      expect(resolved).toEqual(["ASIA_IMDS_SHARED", "ASIA_IMDS_SHARED", "ASIA_IMDS_SHARED"]);
      expect(credentialFetches).toBe(1);
    });
  });

  it("preserves fixed SDK IMDS routes on path-bearing shared-config endpoints across warm refresh, truncated drops, terminal 404 eviction, and rotation", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imds-cfg-path-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    let dropBodyCount = 0;
    let roleMissing = false;
    let generation = "A";
    const observedPaths: string[] = [];
    const server: RequestListener = (req, res) => {
      observedPaths.push(req.url ?? "");
      if (!req.url?.startsWith("/latest/")) {
        res.statusCode = 404;
        res.end("Unexpected path prefix");
        return;
      }
      if (dropBodyCount > 0) {
        dropBodyCount -= 1;
        res.writeHead(200, { "Content-Length": "64" });
        res.write("partial-body");
        req.socket.destroy();
        return;
      }
      if (req.url === "/latest/api/token") {
        res.end("tok");
        return;
      }
      if (req.headers["x-aws-ec2-metadata-token"] !== "tok") {
        res.statusCode = 401;
        res.end("Unauthorized");
        return;
      }
      if (roleMissing) {
        res.statusCode = 404;
        res.end("No role");
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/") {
        res.end("role");
        return;
      }
      res.end(
        JSON.stringify({
          Code: "Success",
          AccessKeyId: `ASIA_${generation}`,
          SecretAccessKey: "synthetic-secret",
          Token: "synthetic-session",
          Expiration: new Date(baseNow + (generation === "A" ? 600_000 : 7_200_000)).toISOString(),
        }),
      );
    };

    await withServer(server, async (url) => {
      await writeFile(
        configFile,
        `[default]\nec2_metadata_service_endpoint = ${url}/custom-sdk-prefix\n`,
      );
      dropBodyCount = 1;
      const { resolved, settled } = captureEmbeddingCredentials();
      const { provider } = await createBedrockEmbeddingProvider({ config: {}, model: "" });
      await provider.embed("cold-recover-from-truncated-body");
      await settled();
      expect(observedPaths.every((p) => p.startsWith("/latest/"))).toBe(true);

      dropBodyCount = 6;
      nowSpy.mockReturnValue(baseNow + 420_000);
      await provider.embed("warm-refresh-transient-outage");
      await settled();

      dropBodyCount = 0;
      roleMissing = true;
      expect(await hasAwsCredentials()).toBe(false);

      roleMissing = false;
      generation = "B";
      nowSpy.mockReturnValue(baseNow + 660_000);
      await provider.embed("post-expiry-refresh");
      await settled();

      expect(resolved).toEqual(["ASIA_A", "ASIA_A", "ASIA_B"]);
    });
  });

  it("preserves IMDSv1 tokenless fallback when token PUT persistently returns 503", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imdsv1-fallback-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    let tokenPuts = 0;
    const v1Server: RequestListener = (req, res) => {
      if (req.url === "/latest/api/token") {
        tokenPuts += 1;
        res.statusCode = 503;
        res.end("Token endpoint unavailable");
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/") {
        res.end("v1-role");
        return;
      }
      res.end(
        JSON.stringify({
          Code: "Success",
          AccessKeyId: "ASIA_IMDSV1_OK",
          SecretAccessKey: "synthetic-secret",
          Token: "synthetic-session",
          Expiration: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    };

    await withAwsServer(v1Server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      const creds = await bedrockCredentialDefaultProvider({})();
      expect(creds.accessKeyId).toBe("ASIA_IMDSV1_OK");
      expect(tokenPuts).toBe(1);
    });
  });

  it("does not retry permanent EC2 404 role absence or disabled IMDS, and stops retry backoff on turn abort", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imds-perm-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    const start = Date.now();
    expect(await hasAwsCredentials()).toBe(false);
    expect(Date.now() - start).toBeLessThan(120);

    vi.stubEnv("AWS_EC2_METADATA_DISABLED", undefined);
    let tokenPuts = 0;
    let roleListGets = 0;
    const imds404: RequestListener = (req, res) => {
      if (req.url === "/latest/api/token" && req.method === "PUT") {
        tokenPuts += 1;
        res.end("tok-404");
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/") {
        roleListGets += 1;
      }
      res.statusCode = 404;
      res.end("Not Found");
    };
    await withAwsServer(imds404, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      expect(await hasAwsCredentials()).toBe(false);
      expect(tokenPuts).toBe(1);
      expect(roleListGets).toBe(1);
      await expect(bedrockCredentialDefaultProvider({})()).rejects.toThrow();
      expect(tokenPuts).toBe(2);
      expect(roleListGets).toBe(2);
    });

    let retryTokenPuts = 0;
    const abortController = new AbortController();
    const imds503Abort: RequestListener = (req, res) => {
      if (req.url === "/latest/api/token") {
        retryTokenPuts += 1;
        setTimeout(() => abortController.abort(new Error("user stopped turn")), 30);
        res.statusCode = 503;
        res.end("Service Unavailable");
        return;
      }
      res.statusCode = 401;
      res.end("Unauthorized");
    };
    await withAwsServer(imds503Abort, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      const result = await streamSimpleBedrock(model, userContext(), {
        signal: abortController.signal,
      }).result();
      expect(result.stopReason).toBe("aborted");
      await new Promise<void>((r) => {
        setTimeout(r, 220);
      });
      expect(retryTokenPuts).toBe(1);
    });
  });

  it("closes an active warm IMDS request when its only chat caller aborts", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imds-warm-abort-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    const controller = new AbortController();
    let tokenPuts = 0;
    let closed = false;
    const imds: RequestListener = (req, res) => {
      if (req.url === "/latest/api/token") {
        if (++tokenPuts === 1) {
          res.end("synthetic-token");
        } else {
          req.socket.once("close", () => {
            closed = true;
          });
          controller.abort();
        }
      } else if (req.url === "/latest/meta-data/iam/security-credentials/") {
        res.end("synthetic-role");
      } else {
        res.end(metadataCredentials("TEST_WARM", 180_000));
      }
    };
    await withServer(imds, async (url) => {
      vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", url);
      const seed = await bedrockCredentialDefaultProvider({})({ forceRefresh: true });
      expect(seed.accessKeyId).toBe("TEST_WARM");
      expect(tokenPuts).toBe(1);
      const result = await streamSimpleBedrock(bedrockModel({ baseUrl: url }), userContext(), {
        signal: controller.signal,
      }).result();
      expect(result.stopReason).toBe("aborted");
      await vi.waitFor(() => expect(closed).toBe(true));
      expect(tokenPuts).toBe(2);
    });
  });

  it("keeps ECS probes bounded while signing clients retry transient credential failures", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-ecs-retry-");
    useAwsFiles(credentialsFile, configFile);
    let lookups = 0;
    const ecs: RequestListener = (_req, res) => {
      if (++lookups <= 2) {
        res.writeHead(500).end("ECS failure");
        return;
      }
      res.end(metadataCredentials("TEST_ECS", 3_600_000));
    };
    await withAwsServer(ecs, "AWS_CONTAINER_CREDENTIALS_FULL_URI", async () => {
      expect(await hasAwsCredentials()).toBe(false);
      expect(lookups).toBe(2);
      lookups = 0;
      const sdk = await loadBedrockControlPlaneSdk();
      const client = sdk.createClient("us-east-1");
      try {
        expect((await client.config.credentials()).accessKeyId).toBe("TEST_ECS");
        expect(lookups).toBe(3);
      } finally {
        client.destroy();
      }
    });
  });

  it("recovers a quoted credential_process profile after falling back to IMDS", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-quoted-process-");
    const dir = path.dirname(configFile);
    const modeFile = path.join(dir, "mode.txt");
    const countFile = path.join(dir, "count.txt");
    const helperScript = path.join(dir, "cred-helper.mjs");
    await Promise.all([
      writeFile(modeFile, "fail"),
      writeFile(countFile, ""),
      writeFile(
        helperScript,
        [
          'import { appendFileSync, readFileSync } from "node:fs";',
          `appendFileSync(${JSON.stringify(countFile)}, "1\\n");`,
          `const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
          'if (mode === "fail") { process.stdout.write("not-json"); process.exit(0); }',
          'process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: "ASIA_PROCESS_RECOVERED", SecretAccessKey: "synthetic-secret", SessionToken: "synthetic-session" }));',
        ].join("\n"),
      ),
      writeFile(
        configFile,
        `[profile "dynamic"] # trailing comment\ncredential_process = ${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)}\n`,
      ),
    ]);
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "dynamic");
    vi.stubEnv("AWS_REGION", "us-east-1");

    let imdsAvailable = false;
    const server: RequestListener = (req, res) => {
      if (!imdsAvailable) {
        res.statusCode = 503;
        res.end("Service Unavailable");
        return;
      }
      if (req.url === "/latest/api/token") {
        res.end("tok");
      } else if (req.url === "/latest/meta-data/iam/security-credentials/") {
        res.end("role");
      } else {
        res.end(
          JSON.stringify({
            Code: "Success",
            AccessKeyId: "ASIA_IMDS_FALLBACK",
            SecretAccessKey: "synthetic-secret",
            Token: "synthetic-session",
            Expiration: new Date(Date.now() + 3_600_000).toISOString(),
          }),
        );
      }
    };

    await withAwsServer(server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      expect(await hasAwsCredentials()).toBe(false);
      const callsWhileDown = (await readFile(countFile, "utf8")).trim().split("\n").filter(Boolean);
      expect(callsWhileDown.length).toBeLessThanOrEqual(2);

      imdsAvailable = true;
      const { resolved, settled } = captureEmbeddingCredentials();
      const { provider } = await createBedrockEmbeddingProvider({ config: {}, model: "" });
      await provider.embed("during-process-outage");
      await settled();
      await writeFile(modeFile, "ok");
      await provider.embed("after-process-recovery");
      await settled();
      expect(resolved).toEqual(["ASIA_IMDS_FALLBACK", "ASIA_PROCESS_RECOVERED"]);
    });
  });

  it("keeps concurrent regionless AssumeRole clients isolated across regions", async () => {
    const { credentialsFile, configFile } = await awsFiles(
      "bedrock-assume-iso-",
      "[source]\naws_access_key_id = AKIA_SOURCE\naws_secret_access_key = synthetic-source-secret\n",
    );
    await writeFile(
      configFile,
      "[profile shared-role]\nrole_arn = arn:aws-us-gov:iam::123456789012:role/BedrockRole\nsource_profile = source\n",
    );
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "shared-role");

    const stsRegions: string[] = [];
    const stsServer: RequestListener = (req, res) => {
      const auth = req.headers.authorization ?? "";
      const region = /Credential=[^/]+\/\d+\/([^/]+)\/sts\/aws4_request/.exec(auth)?.[1] ?? "none";
      stsRegions.push(region);
      if (region === "us-east-1") {
        setTimeout(() => {
          res.statusCode = 403;
          res.end("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>");
        }, 25);
        return;
      }
      res.setHeader("content-type", "text/xml");
      res.end(
        `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIA_GOV_ISOLATED</AccessKeyId><SecretAccessKey>synthetic-gov-secret</SecretAccessKey><SessionToken>synthetic-gov-token</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      );
    };

    await withAwsServer(stsServer, "AWS_ENDPOINT_URL_STS", async () => {
      const commercial = bedrockCredentialDefaultProvider({});
      const govCloud = bedrockCredentialDefaultProvider({});
      const [commercialResult, govResult] = await Promise.allSettled([
        commercial({ callerClientConfig: { region: async () => "us-east-1" } }),
        govCloud({ callerClientConfig: { region: async () => "us-gov-west-1" } }),
      ]);
      expect(commercialResult.status).toBe("rejected");
      expect(govResult.status).toBe("fulfilled");
      if (govResult.status === "fulfilled") {
        expect(govResult.value.accessKeyId).toBe("ASIA_GOV_ISOLATED");
      }
      expect(stsRegions).toEqual(expect.arrayContaining(["us-east-1", "us-gov-west-1"]));
    });
  });
});
