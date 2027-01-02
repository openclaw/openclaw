import { createServer } from "node:http";
import { BedrockClient, GetInferenceProfileCommand } from "@aws-sdk/client-bedrock";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../test-support/hanging-loopback-server.js";
import {
  createBedrockControlPlaneRequestScope,
  loadBedrockControlPlaneSdk,
  runBedrockControlPlaneRequest,
} from "./control-plane.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Bedrock control-plane transport", () => {
  it("does not send when the parent signal is already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled before send");
    controller.abort(reason);
    const send = vi.fn(async () => "unexpected");

    await expect(
      runBedrockControlPlaneRequest({
        operation: "Bedrock pre-aborted request",
        signal: controller.signal,
        send,
      }),
    ).rejects.toBe(reason);
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a transport response that resolves after the deadline", async () => {
    vi.useFakeTimers();
    try {
      const response = createDeferred<string>();
      const request = runBedrockControlPlaneRequest({
        operation: "Bedrock late response",
        send: () => response.promise,
      });

      await vi.advanceTimersByTimeAsync(30_000);
      response.resolve("too late");

      await expect(request).rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the credential scope only when the last live deadline expires", async () => {
    vi.useFakeTimers();
    const holdUntilAborted = (options: { abortSignal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        options.abortSignal?.addEventListener(
          "abort",
          () => reject(options.abortSignal?.reason ?? new Error("aborted")),
          { once: true },
        );
      });
    try {
      const scope = createBedrockControlPlaneRequestScope();
      const foundation = runBedrockControlPlaneRequest({
        operation: "Bedrock ListFoundationModels",
        track: scope.track,
        send: holdUntilAborted,
      });
      foundation.catch(() => {});
      await vi.advanceTimersByTimeAsync(20_000);
      const profiles = runBedrockControlPlaneRequest({
        operation: "Bedrock ListInferenceProfiles",
        track: scope.track,
        send: holdUntilAborted,
      });
      profiles.catch(() => {});
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(foundation).rejects.toMatchObject({ name: "TimeoutError" });
      expect(scope.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(profiles).rejects.toMatchObject({ name: "TimeoutError" });
      expect(scope.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts and closes the real Smithy socket", async () => {
    const requestStarted = createDeferred<{
      path: string | undefined;
      socketClosed: Promise<void>;
    }>();
    const server = createServer((request) => {
      requestStarted.resolve({
        path: request.url,
        socketClosed: new Promise<void>((resolve) => {
          request.socket.once("close", () => {
            resolve();
          });
        }),
      });
    });
    const port = await listenOnLoopback(server);
    const client = new BedrockClient({
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${port}`,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      maxAttempts: 1,
    });
    const controller = new AbortController();
    const reason = new Error("caller cancelled control-plane request");

    try {
      const response = runBedrockControlPlaneRequest({
        operation: "Bedrock GetInferenceProfile",
        signal: controller.signal,
        send: (options) =>
          client.send(
            new GetInferenceProfileCommand({ inferenceProfileIdentifier: "test-profile" }),
            options,
          ),
      });
      const request = await requestStarted.promise;
      expect(request.path).toBe("/inference-profiles/test-profile");

      controller.abort(reason);

      await expect(response).rejects.toMatchObject({ name: "AbortError", cause: reason });
      await request.socketClosed;
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("stops credential retries when the control-plane operation is canceled", async () => {
    let tokenRequests = 0;
    const server = createServer((request) => {
      if (request.url === "/latest/api/token") {
        tokenRequests += 1;
        // Hold the metadata lookup so cancellation must reach the credential waiter.
        return;
      }
      request.socket.destroy();
    });
    const port = await listenOnLoopback(server);
    for (const name of Object.keys(process.env).filter((key) => key.startsWith("AWS_"))) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("AWS_PROFILE", "proof-profile");
    vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", `http://127.0.0.1:${port}`);
    const controller = new AbortController();
    const reason = new Error("control-plane operation canceled");
    const sdk = await loadBedrockControlPlaneSdk();
    const client = sdk.createClient("us-east-1", controller.signal);
    try {
      const createCredentialProvider = client.config.credentialDefaultProvider;
      if (!createCredentialProvider) {
        throw new Error("control-plane client has no credential default provider");
      }
      const pending = createCredentialProvider({ timeout: 10_000, maxRetries: 0 })();
      const deadline = Date.now() + 5_000;
      while (tokenRequests === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const requestsAtAbort = tokenRequests;
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(tokenRequests).toBe(requestsAtAbort);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("stops credential retries when the last list request settles canceled", async () => {
    let tokenRequests = 0;
    const server = createServer((request) => {
      if (request.url === "/latest/api/token") {
        tokenRequests += 1;
        return;
      }
      request.socket.destroy();
    });
    const port = await listenOnLoopback(server);
    for (const name of Object.keys(process.env).filter((key) => key.startsWith("AWS_"))) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("AWS_PROFILE", "proof-profile");
    vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", `http://127.0.0.1:${port}`);
    const listDeadline = new AbortController();
    const reason = new Error("list deadline expired");
    const sdk = await loadBedrockControlPlaneSdk();
    const scope = createBedrockControlPlaneRequestScope();
    const client = sdk.createClient("us-east-1", scope.signal);
    try {
      const createCredentialProvider = client.config.credentialDefaultProvider;
      if (!createCredentialProvider) {
        throw new Error("control-plane client has no credential default provider");
      }
      const pending = createCredentialProvider({ timeout: 60_000, maxRetries: 0 })();
      const pendingSettled = pending.catch((error: unknown) => error);
      const listRequest = runBedrockControlPlaneRequest({
        operation: "Bedrock ListFoundationModels",
        signal: listDeadline.signal,
        track: scope.track,
        send: (options) =>
          new Promise<never>((_resolve, reject) => {
            options.abortSignal?.addEventListener(
              "abort",
              () => reject(options.abortSignal?.reason ?? new Error("aborted")),
              { once: true },
            );
          }),
      });
      listRequest.catch(() => {});
      const waitDeadline = Date.now() + 5_000;
      while (tokenRequests === 0 && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const requestsAtAbort = tokenRequests;
      listDeadline.abort(reason);
      await expect(listRequest).rejects.toBe(reason);
      expect(await pendingSettled).toBe(reason);
      expect(scope.signal.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(tokenRequests).toBe(requestsAtAbort);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
