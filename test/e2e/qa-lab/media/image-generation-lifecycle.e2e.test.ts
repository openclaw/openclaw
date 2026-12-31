import { createServer, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it, vi } from "vitest";
import {
  TINY_PNG_BASE64,
  type MockOpenAiRequestSnapshot,
} from "../../../../extensions/qa-lab/api.js";
import { resolveRuntimePolicySessionKey } from "../../../../src/auto-reply/reply/runtime-policy-session-key.js";
import { writeToolCall } from "../../../../src/gateway/gateway-provider-fixture.test-support.js";
import { writeOpenAiResponsesText } from "../../../helpers/openai-responses-sse.js";
import { readMockRequests, useMediaGateway } from "./media-gateway.test-support.js";
import { listen } from "./media-http.test-support.js";

const MODEL_REF = "mock-openai/gpt-5.6-luna";
const IMAGE_MODEL_REF = "openai/gpt-image-1";
const REQUEST_TEXT =
  "Image generation check IMAGE_TASK_LIFECYCLE: generate the QA lighthouse image.";
const COMPLETION_TEXT = "QA-LIGHTHOUSE-COMPLETION-LINE";
const CONVERSATION = { id: "image-generation-lifecycle", kind: "direct" as const };
const waitFor = <T>(callback: () => T, timeout = 30_000) =>
  vi.waitFor(callback, { interval: 50, timeout });
const REQUESTER_SESSION_KEY = resolveRuntimePolicySessionKey({
  sessionKey: "agent:qa:main",
  ctx: {
    Provider: "qa-channel",
    AccountId: "default",
    ChatType: "direct",
    SenderId: CONVERSATION.id,
  },
});

function writeJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function startControlledImageProvider() {
  const requests: Record<string, unknown>[] = [];
  const pendingResponses = new Set<ServerResponse>();
  let released = false;
  let refused = false;

  const complete = (response: ServerResponse) => {
    pendingResponses.delete(response);
    if (refused) {
      writeJson(response, 400, { error: { message: "The lighthouse could not be drawn." } });
      return;
    }
    writeJson(response, 200, {
      data: [
        {
          b64_json: TINY_PNG_BASE64,
          revised_prompt: "A QA lighthouse with a tiny protocol droid silhouette.",
        },
      ],
    });
  };
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST" || request.url !== "/v1/images/generations") {
        writeJson(response, 404, { error: "not found" });
        return;
      }
      const body = JSON.parse(await text(request)) as Record<string, unknown>;
      requests.push(body);
      if (released) {
        complete(response);
        return;
      }
      pendingResponses.add(response);
    })().catch((error: unknown) => {
      writeJson(response, 400, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  const listener = await listen(server);
  const release = () => {
    released = true;
    for (const response of pendingResponses) {
      complete(response);
    }
  };

  return {
    baseUrl: listener.url,
    requests,
    release,
    refuse() {
      refused = true;
      release();
    },
    async stop() {
      release();
      await listener.stop();
    },
  };
}

function configureImageProvider(
  config: OpenClawConfig,
  imageProviderBaseUrl: string,
): OpenClawConfig {
  const openAiProvider = config.models?.providers?.openai;
  if (!openAiProvider) {
    throw new Error("openai image provider is missing from QA gateway config");
  }
  const defaults = ((config.agents ??= {}).defaults ??= {});
  (defaults.mediaModels ??= {}).image = { primary: IMAGE_MODEL_REF };
  openAiProvider.baseUrl = `${imageProviderBaseUrl}/v1`;
  (openAiProvider.request ??= {}).allowPrivateNetwork = true;
  return config;
}

async function startSilentModel(silentCompletion: boolean) {
  const held = new Set<ServerResponse>();
  const counts = { silent: 0, abandoned: 0, completions: 0 };
  const server = createServer((request, response) => {
    void (async () => {
      const body = await text(request);
      const say = (reply: string) =>
        writeOpenAiResponsesText(response, {
          text: reply,
          messageId: `msg_${Date.now()}`,
          responseId: `resp_${Date.now()}`,
        });
      const completion = body.includes("sourceTool=image_generate");
      if (completion) {
        counts.completions += 1;
      }
      if (!body.includes('"tools"')) {
        say("Lighthouse");
      } else if (completion && !silentCompletion) {
        say(COMPLETION_TEXT);
      } else if (completion || body.includes("function_call_output")) {
        counts.silent += 1;
        held.add(response);
        response.once("close", () => {
          held.delete(response);
          counts.abandoned += 1;
        });
      } else {
        writeToolCall(response, "image_generate", { prompt: "a lighthouse" });
      }
    })();
  });
  const listener = await listen(server);
  return {
    baseUrl: listener.url,
    counts,
    async stop() {
      for (const response of held) {
        response.destroy();
      }
      await listener.stop();
    },
  };
}

async function waitForToolOutput(baseUrl: string, needle: string) {
  return waitFor(async () => {
    const matched = (await readMockRequests(baseUrl)).find(
      (request) =>
        request.allInputText.includes("IMAGE_TASK_LIFECYCLE") &&
        request.toolOutput.includes(needle),
    );
    expect(matched).toBeDefined();
    return matched as MockOpenAiRequestSnapshot;
  });
}

async function readImageTaskStatus(gateway: {
  call: (method: string, params: unknown) => Promise<unknown>;
}) {
  const result = (await gateway.call("tools.invoke", {
    name: "image_generate",
    args: { action: "status" },
    sessionKey: REQUESTER_SESSION_KEY,
  })) as { ok?: boolean; output?: unknown; result?: unknown };
  return JSON.stringify(result);
}

describe("image generation task lifecycle through QA-channel", () => {
  const fixture = useMediaGateway();

  it("deduplicates requests and labels internal completion provenance", async () => {
    const imageProvider = await startControlledImageProvider();
    fixture.track(() => imageProvider.stop());
    const { state, transport, mock, gateway } = await fixture.start({
      primaryModel: MODEL_REF,
      alternateModel: MODEL_REF,
      mutateConfig: (config) => configureImageProvider(config, imageProvider.baseUrl),
    });

    const sendExactRequest = () =>
      transport.sendInbound({
        accountId: "default",
        conversation: CONVERSATION,
        senderId: CONVERSATION.id,
        text: REQUEST_TEXT,
      });

    await sendExactRequest();
    await waitFor(() => expect(imageProvider.requests).toHaveLength(1));

    await sendExactRequest();
    const runningDuplicate = await waitForToolOutput(mock.baseUrl, "is already running");
    const runningReceipt = runningDuplicate.toolOutput.match(
      /Image generation task (\S+) is already running/u,
    )?.[1];
    expect(runningReceipt).toEqual(expect.any(String));
    expect(imageProvider.requests).toHaveLength(1);
    expect(await readImageTaskStatus(gateway)).toContain(runningReceipt);
    const completionLogMark = gateway.markLogs();
    imageProvider.release();
    await waitFor(() => {
      const completions = state
        .getSnapshot()
        .messages.filter(
          (message) =>
            message.direction === "outbound" &&
            message.conversation.id === CONVERSATION.id &&
            message.attachments?.some(
              (attachment) =>
                attachment.kind === "image" &&
                attachment.mimeType === "image/png" &&
                attachment.contentBase64 === TINY_PNG_BASE64,
            ),
        );
      expect(completions).toHaveLength(1);
    }, 90_000);

    let completionRequests: MockOpenAiRequestSnapshot[] = [];
    const completionReentry = await waitFor(async () => {
      completionRequests = await readMockRequests(mock.baseUrl);
      const request = completionRequests.find(
        (snapshot) =>
          snapshot.allInputText.includes("[Inter-session message]") &&
          snapshot.allInputText.includes("sourceTool=image_generate"),
      );
      if (!request) {
        throw new Error("image completion did not re-enter the agent session");
      }
      return request;
    }).catch((cause: unknown) => {
      const requests = completionRequests.map((request) => ({
        cursor: request.cursor,
        sessionId: request.sessionId,
        kind: request.requestKind,
        outcome: request.outcome,
        errorCode: request.errorCode,
        plannedTool: request.plannedToolName,
        runtimeEvent: request.allInputText.includes("Continue the OpenClaw runtime event."),
        interSession: request.allInputText.includes("[Inter-session message]"),
        imageSource: request.allInputText.includes("sourceTool=image_generate"),
        internalChannel: request.allInputText.includes("sourceChannel=internal"),
      }));
      throw new Error(
        `Image completion requests: ${JSON.stringify(requests)}\n${gateway.readLogsSince(completionLogMark)}`,
        { cause },
      );
    });
    expect(completionReentry.allInputText).toContain("sourceChannel=internal");

    await waitFor(async () =>
      expect(await readImageTaskStatus(gateway)).toContain(
        "No active image generation task is currently running",
      ),
    );

    await sendExactRequest();
    const completedDuplicate = await waitForToolOutput(mock.baseUrl, "recently succeeded");
    expect(completedDuplicate.toolOutput).toContain(runningReceipt);

    const plannedCalls = (await readMockRequests(mock.baseUrl)).filter(
      (request) =>
        request.allInputText.includes("IMAGE_TASK_LIFECYCLE") &&
        request.plannedToolName === "image_generate",
    );
    expect(plannedCalls).toHaveLength(3);
    expect(plannedCalls.map((request) => request.plannedToolArgs)).toEqual([
      plannedCalls[0]?.plannedToolArgs,
      plannedCalls[0]?.plannedToolArgs,
      plannedCalls[0]?.plannedToolArgs,
    ]);
    expect(imageProvider.requests).toHaveLength(1);
    const completionOutcomes = state
      .getSnapshot()
      .messages.filter(
        (message) =>
          message.direction === "outbound" &&
          message.conversation.id === CONVERSATION.id &&
          message.attachments?.some((attachment) => attachment.kind === "image"),
      );
    expect(completionOutcomes).toHaveLength(1);
  }, 180_000);

  it.each([
    { name: "picture arrives", refuse: false, silentCompletion: false },
    { name: "picture fails", refuse: true, silentCompletion: false },
    { name: "picture arrives, completion silent", refuse: false, silentCompletion: true },
    { name: "picture fails, completion silent", refuse: true, silentCompletion: true },
  ])(
    "tells the chat the truth when the model goes silent after starting a picture: $name",
    async ({ refuse, silentCompletion }) => {
      const imageProvider = await startControlledImageProvider();
      fixture.track(() => imageProvider.stop());
      const model = await startSilentModel(silentCompletion);
      fixture.track(() => model.stop());
      const { state, transport, gateway } = await fixture.start({
        primaryModel: MODEL_REF,
        alternateModel: MODEL_REF,
        mutateConfig: (config) => {
          configureImageProvider(config, imageProvider.baseUrl);
          const provider = config.models?.providers?.["mock-openai"];
          if (!provider) {
            throw new Error("mock model provider is missing from QA gateway config");
          }
          provider.baseUrl = `${model.baseUrl}/v1`;
          provider.timeoutSeconds = 3;
          return config;
        },
      });
      const group = { id: "silent-model-picture", kind: "group" as const };
      const outbound = () =>
        state
          .getSnapshot()
          .messages.filter(
            (message) => message.direction === "outbound" && message.conversation.id === group.id,
          )
          .map((message) => ({
            text: message.text,
            isError: message.isError ?? false,
            pictures: message.attachments?.length ?? 0,
          }));
      const logMark = gateway.markLogs();
      await transport.sendInbound({
        accountId: "default",
        conversation: group,
        senderId: "qa-operator",
        senderName: "QA Operator",
        text: "@openclaw draw a lighthouse",
      });
      await waitFor(() => expect(imageProvider.requests).toHaveLength(1), 60_000);
      await waitFor(() => expect(model.counts.abandoned).toBeGreaterThan(0), 60_000);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      const beforeResult = outbound();
      if (refuse) {
        imageProvider.refuse();
      } else {
        imageProvider.release();
      }
      await new Promise((resolve) => setTimeout(resolve, 25_000));
      const observed = JSON.stringify(
        { counts: model.counts, beforeResult, outbound: outbound() },
        null,
        1,
      );
      console.log(`OBSERVED ${observed}`);
      console.log(
        gateway
          .readLogsSince(logMark)
          .split("\n")
          .filter((line) => /idle timeout|did not run|abandon|Generated|not confirmed/iu.test(line))
          .map((line) => line.slice(0, 400))
          .join("\n"),
      );
      const failures = outbound().filter(
        (message) => message.isError || /⚠️|stopped responding/u.test(message.text),
      );
      expect(failures.length, observed).toBe(silentCompletion ? 1 : 0);
      expect(outbound().filter((message) => message.pictures > 0).length, observed).toBe(
        refuse ? 0 : 1,
      );
      expect(
        outbound().filter((message) => message.text.includes(COMPLETION_TEXT)).length,
        observed,
      ).toBe(silentCompletion ? 0 : 1);
    },
    180_000,
  );
});
