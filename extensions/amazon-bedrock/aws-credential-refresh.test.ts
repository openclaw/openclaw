import { writeFile } from "node:fs/promises";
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

describe("Bedrock IMDSv2 retry, cross-surface sharing, and profile isolation", () => {
  it("retries transient IMDSv2 token failure and shares credentials across probe, embedding, chat, and discovery", async () => {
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
      expect(tokenlessRejections).toBeGreaterThanOrEqual(1);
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
        if (name === "InvokeModelCommand") {
          return { $metadata: {}, body: new TextEncoder().encode('{"embedding":[1,0]}') };
        }
        return { $metadata: {}, stream: streamEvents([stopEvent]) };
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
      expect(created.provider).not.toBeNull();
      expect(await created.provider?.embed("memory")).toEqual([1, 0]);
      const streamResult = await streamSimpleBedrock(model, userContext()).result();
      expect(streamResult.stopReason).toBe("stop");
      const controlPlane = await loadBedrockControlPlaneSdk();
      const cpClient = controlPlane.createClient("us-east-1");
      try {
        await cpClient.send(controlPlane.createListFoundationModelsCommand());
      } finally {
        cpClient.destroy();
      }
      await Promise.all(pending);

      expect(resolved).toEqual(["ASIA_IMDS_SHARED", "ASIA_IMDS_SHARED", "ASIA_IMDS_SHARED"]);
      expect(credentialFetches).toBe(1);
    });
  });

  it("falls back to still-valid cached IMDS credentials during a pre-expiry outage and refreshes after expiry", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imds-fallback-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    let outage = false;
    let generation = "A";
    const server: RequestListener = (req, res) => {
      if (outage) {
        res.statusCode = 503;
        res.end("Service Unavailable");
        return;
      }
      if (req.url === "/latest/api/token") {
        res.end("tok");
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

    await withAwsServer(server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      const { resolved, settled } = captureEmbeddingCredentials();
      const { provider } = await createBedrockEmbeddingProvider({ config: {}, model: "" });
      await provider.embed("initial");
      await settled();

      outage = true;
      nowSpy.mockReturnValue(baseNow + 420_000);
      await provider.embed("pre-expiry-outage");
      await settled();

      outage = false;
      generation = "B";
      nowSpy.mockReturnValue(baseNow + 660_000);
      await provider.embed("post-expiry-refresh");
      await settled();

      expect(resolved).toEqual(["ASIA_A", "ASIA_A", "ASIA_B"]);
    });
  });

  it("does not retry when EC2 metadata access is explicitly disabled", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imds-disabled-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    const start = Date.now();
    expect(await hasAwsCredentials()).toBe(false);
    expect(Date.now() - start).toBeLessThan(120);
  });

  it("does not retry or cache IMDS fallback when a quoted credential_process profile fails and recovers", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-quoted-process-");
    const dir = path.dirname(configFile);
    const modeFile = path.join(dir, "mode.txt");
    const countFile = path.join(dir, "count.txt");
    const helperScript = path.join(dir, "cred-helper.mjs");
    await writeFile(modeFile, "fail");
    await writeFile(countFile, "");
    await writeFile(
      helperScript,
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(countFile)}, "1\\n");`,
        `const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
        'if (mode === "fail") { process.stdout.write("not-json"); process.exit(0); }',
        'process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: "ASIA_PROCESS_RECOVERED", SecretAccessKey: "synthetic-secret", SessionToken: "synthetic-session" }));',
      ].join("\n"),
    );
    await writeFile(
      configFile,
      `[profile "dynamic"] # trailing comment\ncredential_process = ${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)}\n`,
    );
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
        return;
      }
      if (req.url === "/latest/meta-data/iam/security-credentials/") {
        res.end("role");
        return;
      }
      res.end(
        JSON.stringify({
          Code: "Success",
          AccessKeyId: "ASIA_IMDS_FALLBACK",
          SecretAccessKey: "synthetic-secret",
          Token: "synthetic-session",
          Expiration: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    };

    await withAwsServer(server, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      expect(await hasAwsCredentials()).toBe(false);
      const { readFile } = await import("node:fs/promises");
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

  it("does not retry permanent EC2 404 role absence or ECS container errors", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-imds-perm-");
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_REGION", "us-east-1");

    let tokenPuts = 0;
    const imds404: RequestListener = (req, res) => {
      if (req.url === "/latest/api/token" && req.method === "PUT") {
        tokenPuts += 1;
        res.end("tok-404");
        return;
      }
      res.statusCode = 404;
      res.end("Not Found");
    };

    await withAwsServer(imds404, "AWS_EC2_METADATA_SERVICE_ENDPOINT", async () => {
      expect(await hasAwsCredentials()).toBe(false);
      expect(tokenPuts).toBe(1);
    });

    let ecsRequests = 0;
    const ecs500: RequestListener = (_req, res) => {
      ecsRequests += 1;
      res.statusCode = 500;
      res.end("ECS failure");
    };
    await withAwsServer(ecs500, "AWS_CONTAINER_CREDENTIALS_FULL_URI", async () => {
      expect(await hasAwsCredentials()).toBe(false);
      expect(ecsRequests).toBeLessThanOrEqual(4);
    });
  });

  it("keeps concurrent regionless AssumeRole clients isolated across regions", async () => {
    const { credentialsFile, configFile } = await awsFiles("bedrock-assume-iso-");
    await writeFile(
      credentialsFile,
      [
        "[source]",
        "aws_access_key_id = AKIA_SOURCE",
        "aws_secret_access_key = synthetic-source-secret",
      ].join("\n"),
    );
    await writeFile(
      configFile,
      [
        "[profile shared-role]",
        "role_arn = arn:aws-us-gov:iam::123456789012:role/BedrockRole",
        "source_profile = source",
      ].join("\n"),
    );
    useAwsFiles(credentialsFile, configFile);
    vi.stubEnv("AWS_PROFILE", "shared-role");

    const stsRegions: string[] = [];
    const stsServer: RequestListener = (req, res) => {
      const auth = String(req.headers.authorization ?? "");
      const regionMatch = /Credential=[^/]+\/\d+\/([^/]+)\/sts\/aws4_request/.exec(auth);
      const region = regionMatch?.[1] ?? "unknown";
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
        [
          '<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">',
          "<AssumeRoleResult><Credentials>",
          "<AccessKeyId>ASIA_GOV_ISOLATED</AccessKeyId>",
          "<SecretAccessKey>synthetic-gov-secret</SecretAccessKey>",
          "<SessionToken>synthetic-gov-token</SessionToken>",
          `<Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration>`,
          "</Credentials></AssumeRoleResult>",
          "</AssumeRoleResponse>",
        ].join(""),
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
      expect(stsRegions).toContain("us-east-1");
      expect(stsRegions).toContain("us-gov-west-1");
    });
  });
});
