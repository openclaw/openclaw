import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { getModelLlmRuntime } from "../../llm/model-runtime-binding.js";
import * as pdfExtract from "../../media/pdf-extract.js";
import * as webMedia from "../../media/web-media.js";
import type {
  ModelRequestHooks,
  PluginHookBeforeModelRequestEvent,
} from "../../plugins/hook-model.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook, createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withEnvAsync } from "../../test-utils/env.js";
import * as authProfileRuntime from "../auth-profiles/store-runtime.js";
import * as modelResolution from "../embedded-agent-runner/model.js";
import * as modelAuth from "../model-auth.js";
import * as preparedRuntime from "../prepared-model-runtime.js";
import { startCompletionServer } from "../simple-completion.test-support.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { createContainerWorkspaceSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { createMediaModelPolicyFixture } from "./media-model-policy.test-support.js";
import * as pdfNative from "./pdf-native-providers.js";
import { createPdfTool } from "./pdf-tool.js";
import * as pdfModelConfig from "./pdf-tool.model-config.js";
import {
  createPdfToolInfraStub,
  FAKE_PDF_MEDIA,
  resetPdfToolAuthEnv,
  withPreparedRuntimeFacts,
} from "./pdf-tool.test-support.js";

const completeMock = vi.hoisted(() => vi.fn());
vi.mock("../../llm/stream.js", async () => {
  const actual = await vi.importActual<typeof import("../../llm/stream.js")>("../../llm/stream.js");
  return { ...actual, completeSimple: completeMock };
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { stubPdfToolInfra, createPdfModelRegistry } = createPdfToolInfraStub(completeMock);
const ANTHROPIC = "anthropic/claude-opus-4-6";
const OPENAI = "openai/gpt-5.4-mini";
const FALLBACK = "openai/gpt-5.4";
const pdfConfig = (primary: string): OpenClawConfig => ({
  agents: { defaults: { pdfModel: { primary } } },
});
type Options = Omit<NonNullable<Parameters<typeof createPdfTool>[0]>, "agentDir">;
let agentDir: string;

beforeEach(() => {
  agentDir = tempDirs.make("openclaw-pdf-");
  resetPdfToolAuthEnv();
  completeMock.mockReset();
  const authStore = { version: 1, profiles: {} };
  vi.spyOn(authProfileRuntime, "ensureAuthProfileStoreAsync").mockResolvedValue(authStore);
  vi.spyOn(
    authProfileRuntime,
    "ensureAuthProfileStoreWithoutExternalProfilesAsync",
  ).mockResolvedValue(authStore);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function tool(options: Options = {}) {
  return (
    createPdfTool({ agentDir, config: pdfConfig(ANTHROPIC), ...options }) ??
    expect.fail("expected PDF tool")
  );
}
const summary = (text = "fallback summary") =>
  makeAssistantMessageFixture({
    stopReason: "stop",
    errorMessage: undefined,
    content: [{ type: "text", text }],
  });
async function native(options: Options = {}, mockLoad = true) {
  const infra = await stubPdfToolInfra({
    provider: "anthropic",
    input: ["text", "document"],
    mockLoad,
  });
  const analyze = vi.spyOn(pdfNative, "anthropicAnalyzePdf").mockResolvedValue("native summary");
  return { ...infra, analyze, pdf: tool(options) };
}
async function extraction(api = "openai-responses", config = pdfConfig(OPENAI), baseUrl?: string) {
  const infra = await stubPdfToolInfra({ provider: "openai", api, input: ["text"], baseUrl });
  const extract = vi
    .spyOn(pdfExtract, "extractPdfContent")
    .mockResolvedValue({ text: "Extracted content", images: [] });
  completeMock.mockResolvedValue(summary());
  return { ...infra, extract, pdf: tool({ config }) };
}
function usePdfScreeningPolicy(policy: ModelRequestHooks["before_model_request"]) {
  const registry = createMockPluginRegistry([]);
  addTestHook({
    registry,
    pluginId: "test-plugin",
    hookName: "before_model_request",
    handler: policy,
  });
  initializeGlobalHookRunner(registry);
  completeMock.mockImplementation((model, completionContext, options) => {
    const runtime = getModelLlmRuntime(model) ?? expect.fail("expected scoped PDF runtime");
    return runtime.streamSimple(model, completionContext, options).result();
  });
}

type TextItem = { type: string; text?: string };
type Context = { systemPrompt?: string; messages?: { content?: TextItem[] }[] };
const context = (): Context | undefined => completeMock.mock.calls[0]?.[1];
const contextText = () =>
  context()
    ?.messages?.[0]?.content?.map((item) => item.text ?? "")
    .join("\n");
async function withWork<T>(run: () => Promise<T>) {
  const work = new AsyncWorkScope();
  try {
    return await work.track(run);
  } finally {
    await work.drain();
  }
}
const textContent = (text: string) => [{ type: "text" as const, text }];
async function writePdf(relativePath: string, root = agentDir, bytes = FAKE_PDF_MEDIA.buffer) {
  const file = path.join(root, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  return file;
}

it("resolves deferred model config before loading PDFs", async () => {
  const resolve = vi.spyOn(pdfModelConfig, "resolvePdfModelConfigForTool").mockReturnValue(null);
  const load = vi.spyOn(webMedia, "loadWebMediaRaw");
  const pdf = tool({
    config: { agents: { defaults: { model: { primary: FALLBACK } } } },
  });
  expect(resolve).not.toHaveBeenCalled();
  await expect(pdf.execute("pdf", { pdf: "/tmp/doc.pdf" })).rejects.toThrow(
    "No PDF model configured.",
  );
  expect(resolve).toHaveBeenCalledOnce();
  expect(load).not.toHaveBeenCalled();
});

it("sends workspace-relative PDF bytes directly to a native provider", async () => {
  const workspaceDir = path.join(agentDir, "workspace");
  const bytes = Buffer.from("%PDF-1.4 workspace payload");
  await writePdf("docs/guide.pdf", workspaceDir, bytes);
  const { pdf, analyze } = await native({ workspaceDir, fsPolicy: { workspaceOnly: true } }, false);
  const extract = vi.spyOn(pdfExtract, "extractPdfContent");
  const result = await pdf.execute("pdf", { pdf: "docs/guide.pdf", prompt: "summarize" });
  expect(analyze.mock.calls[0]?.[0].pdfs[0]?.base64).toBe(bytes.toString("base64"));
  expect(extract).not.toHaveBeenCalled();
  expect(result.content).toEqual(textContent("native summary"));
  expect(getInternalToolResultContentSource(result)).toBeUndefined();
});

it("rejects paths outside the workspace", async () => {
  const workspaceDir = tempDirs.make("openclaw-pdf-ws-");
  const outside = await writePdf("secret.pdf", tempDirs.make("openclaw-pdf-out-"));
  await expect(
    tool({ workspaceDir, fsPolicy: { workspaceOnly: true } }).execute("pdf", { pdf: outside }),
  ).rejects.toThrow(/not under an allowed directory/i);
});

it("rejects data URLs", async () => {
  const result = await tool().execute("pdf", { pdf: "data:application/pdf;base64,JVBERi0xLjQ=" });
  expect(result.details).toMatchObject({ error: "unsupported_pdf_reference" });
});

it("admits managed inbound refs under workspace-only policy", async () => {
  const stateDir = tempDirs.make("openclaw-pdf-inbound-");
  await writePdf("media/inbound/claim.pdf", stateDir);
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    const { pdf, loadSpy } = await native({ fsPolicy: { workspaceOnly: true } }, false);
    const result = await pdf.execute("pdf", { pdf: "media://inbound/claim.pdf" });
    expect(loadSpy).toHaveBeenCalledWith(
      "media://inbound/claim.pdf",
      expect.objectContaining({ localRoots: [path.join(stateDir, "media")] }),
    );
    expect(result.content).toEqual(textContent("native summary"));
  });
});

it("resolves a producer-staged bare PDF handle", async () => {
  const workspaceDir = tempDirs.make("openclaw-pdf-sandbox-");
  const stagedPath = "media/inbound/openclaw-staged-proof/input-file_upload.pdf";
  await writePdf(stagedPath, workspaceDir);
  const { pdf } = await native(
    {
      workspaceDir,
      fsPolicy: { workspaceOnly: true },
      sandbox: {
        root: workspaceDir,
        bridge: createContainerWorkspaceSandboxFsBridge(workspaceDir),
        stagedMediaPaths: new Map([["file_upload", stagedPath]]),
      },
    },
    false,
  );
  const result = await pdf.execute("pdf", { pdf: "file_upload" });
  expect(result.content).toEqual(textContent("native summary"));
  expect(result.details).toMatchObject({ rewrittenFrom: "file_upload" });
});

it("passes web_fetch SSRF policy to remote PDF loading and marks the result as network content", async () => {
  const { pdf, loadSpy } = await native({
    config: {
      ...pdfConfig(ANTHROPIC),
      tools: { web: { fetch: { ssrfPolicy: { allowRfc2544BenchmarkRange: true } } } },
    },
  });
  const result = await pdf.execute("pdf", {
    pdf: "http://198.18.0.153/doc.pdf",
    maxBytesMb: "0.5",
  });
  expect(getInternalToolResultContentSource(result)).toBe("network");
  expect(loadSpy).toHaveBeenCalledWith(
    "http://198.18.0.153/doc.pdf",
    expect.objectContaining({
      maxBytes: 524_288,
      readIdleTimeoutMs: 120_000,
      ssrfPolicy: { allowRfc2544BenchmarkRange: true },
    }),
  );
  expect(modelAuth.getApiKeyForModelCore).toHaveBeenCalledWith(
    expect.objectContaining({ secretSentinels: true }),
  );
});

it.each([
  ["1-100,2.5", "2.5"],
  ["1,9007199254740992", "9007199254740992"],
])("rejects invalid page selection %s before media or provider work", async (pages, invalid) => {
  const { pdf, loadSpy, extract } = await extraction();
  await expect(pdf.execute("pdf", { pdf: "/tmp/doc.pdf", pages })).rejects.toThrow(
    `Invalid page number: "${invalid}"`,
  );
  expect(loadSpy).not.toHaveBeenCalled();
  expect(extract).not.toHaveBeenCalled();
  expect(completeMock).not.toHaveBeenCalled();
});

it.each([
  ["pages", "999"],
  ["password", "test-password"],
])("rejects %s for native providers", async (field, value) => {
  const { pdf, analyze } = await native();
  await expect(pdf.execute("pdf", { pdf: "/tmp/doc.pdf", [field]: value })).rejects.toThrow(
    `${field} is not supported with native PDF providers`,
  );
  expect(analyze).not.toHaveBeenCalled();
});

it("selects later pages and reports partial extraction to both models", async () => {
  const { pdf, extract } = await extraction("openai-responses", {
    agents: { defaults: { pdfModel: { primary: OPENAI }, pdfMaxPages: 2 } },
  });
  completeMock.mockResolvedValue({ ...summary("  fallback summary  "), stopReason: "toolUse" });
  const result = await pdf.execute("pdf", {
    pdf: "/tmp/doc.pdf",
    pages: "21-23",
    password: " secret ",
    prompt: "summarize",
  });
  expect(extract).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pageNumbers: [21, 22], maxPages: 2, password: " secret " }),
  );
  const notice = "[Partial document: requested page selection limited to 2 pages.]";
  expect(contextText()).toContain(`${notice}\n`);
  expect(contextText()).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
  expect(result.content).toEqual(textContent(`${notice}\nfallback summary`));
  expect(result.details).toMatchObject({ native: false, model: OPENAI });
});

it("keeps partial-document notices in PDF order", async () => {
  const { pdf, extract } = await extraction();
  extract
    .mockResolvedValueOnce({
      text: "First document",
      images: [],
      metadata: { textTruncated: true, imagesTruncated: false },
    })
    .mockResolvedValueOnce({
      text: "Second document",
      images: [],
      metadata: { textTruncated: false, imagesTruncated: true },
    });
  const result = await pdf.execute("pdf", { pdfs: ["/tmp/first.pdf", "/tmp/second.pdf"] });
  expect(contextText()).toContain("[PDF 1 text]\n[Partial document: text truncated.]");
  expect(contextText()).toContain("[PDF 2 text]\n[Partial document: image rendering truncated.]");
  expect(result.content).toEqual(
    textContent(
      "PDF 1: [Partial document: text truncated.]\n" +
        "PDF 2: [Partial document: image rendering truncated.]\nfallback summary",
    ),
  );
});

it.each([
  { stopReason: "stop", errorMessage: "  bad request  ", expected: ": bad request" },
  { stopReason: "error", errorMessage: undefined, expected: "" },
  { stopReason: "aborted", errorMessage: undefined, expected: "" },
] as const)(
  "reports failed PDF output before its text ($stopReason)",
  async ({ stopReason, errorMessage, expected }) => {
    const { pdf } = await extraction();
    completeMock.mockResolvedValue({
      ...summary("must not hide the failure"),
      stopReason,
      errorMessage,
    });
    await expect(pdf.execute("pdf", { pdf: "/tmp/doc.pdf" })).rejects.toThrow(
      `PDF model failed (${OPENAI})${expected}`,
    );
  },
);

it("rejects extracted PDF responses without visible text", async () => {
  const { pdf } = await extraction();
  completeMock.mockResolvedValue({
    ...summary(),
    content: [{ type: "thinking", thinking: "private" }],
  });
  await expect(pdf.execute("pdf", { pdf: "/tmp/doc.pdf" })).rejects.toThrow(
    `PDF model returned no text (${OPENAI}).`,
  );
});

it("keeps local extraction worker overload out of provider fallback", async () => {
  const { pdf, extract } = await extraction("openai-responses", {
    agents: { defaults: { pdfModel: { primary: OPENAI, fallbacks: [FALLBACK] } } },
  });
  const overload = new WorkerTaskError("worker task capacity reached", "overloaded");
  extract.mockRejectedValueOnce(overload);

  await expect(pdf.execute("pdf", { pdf: "/tmp/doc.pdf", prompt: "summarize" })).rejects.toBe(
    overload,
  );
  expect(extract).toHaveBeenCalledOnce();
  expect(completeMock).not.toHaveBeenCalled();
});

it.each([
  ["openai-completions", "denial"],
  ["openai-completions", "unserializable replacement"],
  ["mistral-conversations", "denial"],
  ["mistral-conversations", "unserializable replacement"],
  ["anthropic-messages", "denial"],
  ["anthropic-messages", "unserializable replacement"],
  ["anthropic-messages", "invalid messages"],
] as const)("stops %s PDF fallback after a model-request policy %s", async (api, failure) => {
  let requests = 0;
  await using server = await startCompletionServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  const { pdf } = await extraction(
    api,
    { agents: { defaults: { pdfModel: { primary: OPENAI, fallbacks: [FALLBACK, ANTHROPIC] } } } },
    server.baseUrl,
  );
  const analyze = vi.spyOn(pdfNative, "anthropicAnalyzePdf").mockResolvedValue("must not be sent");
  const policy = vi.fn((event: PluginHookBeforeModelRequestEvent) => {
    if (failure === "denial") {
      throw new Error("Blocked by screening policy");
    }
    if (typeof event.payload !== "object" || event.payload === null) {
      throw new Error("expected object request payload");
    }
    if (failure === "invalid messages") {
      Reflect.set(event.payload, "messages", null);
    } else {
      Reflect.set(event.payload, "metadata", { child: event.payload });
    }
    return { payload: event.payload };
  });
  usePdfScreeningPolicy(policy);
  try {
    await expect(
      pdf.execute("pdf", { pdf: "/fixture/doc.pdf", prompt: "summarize" }),
    ).rejects.toThrow(
      failure === "denial"
        ? "Blocked by screening policy"
        : failure === "invalid messages"
          ? /null/i
          : /circular/i,
    );
    expect(policy).toHaveBeenCalledOnce();
    expect(completeMock).toHaveBeenCalledOnce();
    if (api === "mistral-conversations") {
      expect(await completeMock.mock.results[0]?.value).toMatchObject({
        errorCode: "model_request_policy_denied",
      });
    }
    expect(analyze).not.toHaveBeenCalled();
    expect(requests).toBe(0);
  } finally {
    resetGlobalHookRunner();
  }
});

it("serializes screened Anthropic PDF metadata once before SDK dispatch", async () => {
  const { anthropicEvents } =
    await import("../../../packages/ai/src/provider-transport-parity.test-support.js");
  const requests: { contentType: string | undefined; body: unknown }[] = [];
  await using server = await startCompletionServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({ contentType: request.headers["content-type"], body: JSON.parse(body) });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        anthropicEvents
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join(""),
      );
    });
  });
  const { pdf } = await extraction(
    "anthropic-messages",
    { agents: { defaults: { pdfModel: { primary: OPENAI, fallbacks: [FALLBACK, ANTHROPIC] } } } },
    server.baseUrl,
  );
  const analyze = vi.spyOn(pdfNative, "anthropicAnalyzePdf").mockResolvedValue("must not be sent");
  let serializations = 0;
  const policy = vi.fn((event: PluginHookBeforeModelRequestEvent) => {
    if (typeof event.payload !== "object" || event.payload === null) {
      throw new Error("expected Anthropic request object");
    }
    let payloadSerializations = 0;
    Reflect.set(event.payload, "metadata", {
      toJSON() {
        serializations++;
        payloadSerializations++;
        if (payloadSerializations > 1) {
          throw new Error("Anthropic metadata must only be serialized once");
        }
        return { user_id: "pdf-policy-test" };
      },
    });
    return { payload: event.payload };
  });
  usePdfScreeningPolicy(policy);
  try {
    const result = await pdf.execute("pdf", { pdf: "/fixture/doc.pdf", prompt: "summarize" });
    expect(result.content).toEqual(textContent("Hello world"));
    expect(result.details).toMatchObject({ native: false, model: OPENAI });
    expect(serializations).toBe(1);
    expect(policy).toHaveBeenCalledOnce();
    expect(completeMock).toHaveBeenCalledOnce();
    expect(analyze).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      contentType: "application/json",
      body: { metadata: { user_id: "pdf-policy-test" } },
    });
  } finally {
    resetGlobalHookRunner();
  }
});

it.each(["plain", "stateful"] as const)(
  "preserves Mistral SDK normalization and provider fallback (%s metadata)",
  async (metadataKind) => {
    const requests: unknown[] = [];
    const envelopes: {
      method: string | undefined;
      url: string | undefined;
      contentType: string | undefined;
      contentLength: string | undefined;
      marker: string | string[] | undefined;
      bytes: number;
    }[] = [];
    await using server = await startCompletionServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push(JSON.parse(body));
        envelopes.push({
          method: request.method,
          url: request.url,
          contentType: request.headers["content-type"],
          contentLength: request.headers["content-length"],
          marker: request.headers["x-policy-fixture"],
          bytes: Buffer.byteLength(body),
        });
        if (requests.length === 1) {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ message: "temporary provider failure" }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({
            id: "sdk-response",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture-model",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "SDK answer" },
                finish_reason: "stop",
              },
            ],
          })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    const { pdf, extract } = await extraction(
      "mistral-conversations",
      { agents: { defaults: { pdfModel: { primary: OPENAI, fallbacks: [FALLBACK, ANTHROPIC] } } } },
      server.baseUrl,
    );
    const analyze = vi
      .spyOn(pdfNative, "anthropicAnalyzePdf")
      .mockResolvedValue("must not be sent");
    const serializations: { count: number }[] = [];
    const policy = vi.fn((event: PluginHookBeforeModelRequestEvent) => {
      if (typeof event.payload !== "object" || event.payload === null) {
        throw new Error("expected object request payload");
      }
      if (metadataKind === "plain") {
        expect(event.payload).toHaveProperty("metadata.bytes", "AQID");
        expect(event.payload).not.toHaveProperty("screeningCycle");
        Reflect.set(event.payload, "metadata", { bytes: "AQID", screened: true });
      } else {
        const counter = { count: 0 };
        serializations.push(counter);
        Reflect.set(event.payload, "metadata", {
          toJSON() {
            if (++counter.count > 1) {
              throw new Error("Mistral metadata must only be serialized once");
            }
            return { bytes: "AQID", screened: true };
          },
        });
      }
      return { payload: event.payload };
    });
    usePdfScreeningPolicy(policy);
    completeMock.mockImplementation((model, completionContext, options) => {
      const runtime = getModelLlmRuntime(model) ?? expect.fail("expected scoped PDF runtime");
      return runtime
        .streamSimple(model, completionContext, {
          ...options,
          headers: { ...options?.headers, "content-length": "1", "x-policy-fixture": "retained" },
          onPayload: (payload, payloadModel) => {
            if (typeof payload !== "object" || payload === null) {
              throw new Error("expected SDK request payload");
            }
            Reflect.set(payload, "metadata", { bytes: new Uint8Array([1, 2, 3]) });
            if (metadataKind === "plain") {
              Reflect.set(payload, "screeningCycle", payload);
            }
            return options.onPayload?.(payload, payloadModel);
          },
        })
        .result();
    });
    try {
      const result = await pdf.execute("pdf", { pdf: "/fixture/doc.pdf", prompt: "summarize" });
      if (metadataKind === "stateful") {
        expect(serializations.map(({ count }) => count)).toEqual([1, 1]);
      }
      expect(result.content).toEqual(textContent("SDK answer"));
      expect(result.details).toMatchObject({ model: FALLBACK, native: false });
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request).toMatchObject({ metadata: { bytes: "AQID", screened: true } });
        expect(request).not.toHaveProperty("screeningCycle");
      }
      for (const envelope of envelopes) {
        expect(envelope).toMatchObject({
          method: "POST",
          url: "/v1/v1/chat/completions",
          contentType: "application/json",
          marker: "retained",
        });
        expect(envelope.contentLength).toBe(String(envelope.bytes));
      }
      expect(policy).toHaveBeenCalledTimes(2);
      expect(completeMock).toHaveBeenCalledTimes(2);
      expect(extract).toHaveBeenCalledOnce();
      expect(analyze).not.toHaveBeenCalled();
    } finally {
      resetGlobalHookRunner();
    }
  },
);

it("stops Mistral PDF fallback when cancelled during final screening", async () => {
  let requests = 0;
  await using server = await startCompletionServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  const { pdf } = await extraction(
    "mistral-conversations",
    { agents: { defaults: { pdfModel: { primary: OPENAI, fallbacks: [FALLBACK, ANTHROPIC] } } } },
    server.baseUrl,
  );
  const analyze = vi.spyOn(pdfNative, "anthropicAnalyzePdf").mockResolvedValue("must not be sent");
  const controller = new AbortController();
  const policy = vi.fn(() => {
    controller.abort(new DOMException("Mistral screening cancelled", "AbortError"));
  });
  usePdfScreeningPolicy(policy);
  try {
    await expect(
      pdf.execute("pdf", { pdf: "/fixture/doc.pdf", prompt: "summarize" }, controller.signal),
    ).rejects.toThrow("Mistral screening cancelled");
    expect(policy).toHaveBeenCalledOnce();
    expect(completeMock).toHaveBeenCalledOnce();
    expect(await completeMock.mock.results[0]?.value).toMatchObject({ stopReason: "aborted" });
    expect(requests).toBe(0);
    expect(analyze).not.toHaveBeenCalled();
  } finally {
    resetGlobalHookRunner();
  }
});

it.each(["transport error", "provider refusal"] as const)(
  "reuses successful extraction after a genuine provider failure (%s)",
  async (failure) => {
    const { pdf, extract } = await extraction("openai-responses", {
      agents: { defaults: { pdfModel: { primary: OPENAI, fallbacks: [FALLBACK] } } },
    });
    extract.mockResolvedValue({ text: "Recovered document content", images: [] });
    if (failure === "transport error") {
      completeMock.mockRejectedValueOnce(
        Object.assign(new Error("temporary provider failure"), { status: 503 }),
      );
    } else {
      completeMock.mockResolvedValueOnce({
        ...summary(),
        stopReason: "error",
        errorCode: "cyber_policy",
        errorMessage: "Provider declined the request",
      });
    }
    completeMock.mockResolvedValue(summary("Recovered PDF summary"));

    const result = await pdf.execute("pdf", { pdf: "/tmp/doc.pdf", prompt: "summarize" });
    expect(result.content).toEqual(textContent("Recovered PDF summary"));
    expect(result.details).toMatchObject({ model: FALLBACK, native: false });
    expect(contextText()).toContain("Recovered document content");
    expect(extract).toHaveBeenCalledOnce();
    expect(completeMock).toHaveBeenCalledTimes(2);
  },
);

it.each(["bedrock-converse-stream", "openai-completions"])(
  "allows keyless AWS SDK auth only for the Bedrock transport (%s)",
  async (api) => {
    vi.stubEnv("AWS_PROFILE", "");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "");
    const { setRuntimeApiKey } = await stubPdfToolInfra({
      provider: "amazon-bedrock",
      api,
      input: ["text", "image"],
    });
    vi.mocked(modelAuth.getApiKeyForModelCore).mockResolvedValue({
      apiKey: "",
      source: "aws-sdk default chain",
      mode: "aws-sdk",
    });
    vi.mocked(modelAuth.requireApiKey).mockImplementation(() => {
      throw new Error("must not require a literal API key");
    });
    vi.spyOn(pdfExtract, "extractPdfContent").mockResolvedValue({
      text: "Extracted content",
      images: [],
    });
    completeMock.mockResolvedValue(summary("Bedrock summary"));
    const config: OpenClawConfig =
      api === "bedrock-converse-stream"
        ? {
            agents: { defaults: { model: "amazon-bedrock/text-1" } },
            models: {
              providers: {
                "amazon-bedrock": {
                  baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
                  auth: "aws-sdk",
                  api: "bedrock-converse-stream",
                  models: [
                    {
                      id: "vision-1",
                      name: "Bedrock Vision",
                      input: ["text", "image"],
                      reasoning: false,
                      contextWindow: 16_000,
                      maxTokens: 4_096,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                },
              },
            },
          }
        : pdfConfig("amazon-bedrock/us.anthropic.claude-sonnet-4-6");
    const pdf = tool({ config });
    if (api !== "bedrock-converse-stream") {
      vi.mocked(modelAuth.requireApiKey).mockRestore();
      await expect(pdf.execute("pdf", { pdf: "/tmp/doc.pdf" })).rejects.toThrow("No API key");
      expect(completeMock).not.toHaveBeenCalled();
      return;
    }
    expect((await pdf.execute("pdf", { pdf: "/tmp/doc.pdf" })).content).toEqual(
      textContent("Bedrock summary"),
    );
    expect(modelAuth.requireApiKey).not.toHaveBeenCalled();
    expect(setRuntimeApiKey).not.toHaveBeenCalled();
    expect(completeMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "amazon-bedrock", id: "vision-1", api }),
      expect.anything(),
      expect.objectContaining({ apiKey: "" }),
      expect.any(Function),
    );
  },
);

it("reports omitted images for a text-only model and supplies Codex instructions", async () => {
  const codexLogin = {
    version: 1,
    profiles: {
      "openai:default": {
        provider: "openai",
        type: "oauth" as const,
        access: "test-access",
        refresh: "test-refresh",
        expires: 4_102_444_800_000,
      },
    },
  };
  vi.mocked(authProfileRuntime.ensureAuthProfileStoreAsync).mockResolvedValue(codexLogin);
  vi.mocked(
    authProfileRuntime.ensureAuthProfileStoreWithoutExternalProfilesAsync,
  ).mockResolvedValue(codexLogin);
  const { pdf, extract } = await extraction("openai-chatgpt-responses", pdfConfig(FALLBACK));
  vi.mocked(modelAuth.getApiKeyForModelCore).mockResolvedValue({
    apiKey: "test-access",
    mode: "oauth",
    profileId: "openai:default",
    source: "profile:openai:default",
  });
  extract.mockResolvedValue({
    text: "Extracted content",
    images: [{ type: "image", data: "base64img", mimeType: "image/png" }],
    metadata: { textTruncated: false, imagesTruncated: false },
  });
  completeMock.mockResolvedValue(summary("codex summary"));
  const result = await pdf.execute("pdf", { pdf: "/tmp/doc.pdf", prompt: "summarize" });
  const notice = "[Partial document: image rendering truncated.]";
  expect(result.content).toEqual(textContent(`${notice}\ncodex summary`));
  expect(context()?.messages?.[0]?.content?.some((item) => item.type === "image")).toBe(false);
  expect(contextText()).toContain(notice);
  expect(result.details).toMatchObject({ native: false, model: FALLBACK });
  expect(completeMock).toHaveBeenCalledOnce();
  expect(context()?.systemPrompt).toContain("Analyze the provided PDF content");
});

it.each(["before", "during"])(
  "cancels %s download without paid calls or further downloads",
  async (when) => {
    const { pdf, analyze, loadSpy } = await native();
    const controller = new AbortController();
    const started = createDeferredCore();
    if (when === "before") {
      controller.abort();
    } else {
      loadSpy.mockImplementation(async (_url, options) => {
        const signal = typeof options === "object" ? options.requestInit?.signal : undefined;
        expect(signal).toBe(controller.signal);
        started.resolve();
        return await new Promise<never>((_, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted", { cause: signal.reason })),
            { once: true },
          );
        });
      });
    }
    const execution = pdf.execute(
      "pdf",
      { pdfs: ["/tmp/a.pdf", "/tmp/b.pdf", "/tmp/c.pdf"] },
      controller.signal,
    );
    if (when === "during") {
      await started.promise;
      controller.abort();
    }
    await expect(execution).rejects.toThrow();
    expect(loadSpy).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
    expect(analyze).not.toHaveBeenCalled();
    expect(completeMock).not.toHaveBeenCalled();
  },
);

it("uses the committed runtime generation for native PDF model selection", async () => {
  await stubPdfToolInfra({
    provider: "google",
    api: "google-generative-ai",
    input: ["text", "document"],
  });
  const modelRegistry = createPdfModelRegistry(() => ({
    provider: "google",
    api: "google-generative-ai",
    maxTokens: 8192,
    input: ["text", "document"],
  }));
  const release = vi.fn(async () => {});
  vi.mocked(preparedRuntime.acquireAgentRunPreparedModelRuntime).mockResolvedValueOnce({
    snapshot: withPreparedRuntimeFacts({
      agentDir: "/tmp/committed-pdf-agent",
      workspaceDir: path.join(agentDir, "committed-workspace"),
      config: pdfConfig("google/gemini-2.5-pro"),
      createStores: () => ({ authStorage: { setRuntimeApiKey: vi.fn() }, modelRegistry }),
    }),
    run: <T>(run: () => T): T => run(),
    [Symbol.asyncDispose]: release,
  } as never);
  const analyze = vi
    .spyOn(pdfNative, "geminiAnalyzePdf")
    .mockResolvedValue("committed native summary");
  const pdf = tool({ workspaceDir: path.join(agentDir, "requested-workspace") });
  const result = await withWork(() =>
    pdf.execute("pdf", { pdf: "/tmp/doc.pdf", prompt: "summarize" }),
  );
  expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ modelId: "gemini-2.5-pro" }));
  expect(result.details).toMatchObject({ model: "google/gemini-2.5-pro", native: true });
  expect(release).toHaveBeenCalledOnce();
});

it.each([
  { source: "admitted", scenario: "denied override" },
  { source: "direct", scenario: "permitted fallback" },
] as const)(
  "preserves $source requester model policy for $scenario",
  async ({ source, scenario }) => {
    const { loadSpy } = await stubPdfToolInfra({
      provider: "test-provider",
      api: "openai-completions",
      input: ["text"],
    });
    let sourceHolds = 0;
    const { cfg, runWithRequester } = createMediaModelPolicyFixture(
      "pdf",
      "pdf-reader",
      source,
      (delta) => {
        sourceHolds += delta;
      },
    );
    vi.spyOn(pdfExtract, "extractPdfContent").mockResolvedValue({
      text: "Synthetic document text",
      images: [],
    });
    completeMock.mockResolvedValue(summary("Allowed PDF answer."));
    const pdfTool = tool({ config: cfg });
    const args = {
      pdfs: ["/tmp/synthetic.pdf"],
      prompt: "Answer using this PDF.",
      model: scenario === "denied override" ? "blocked-alias" : undefined,
    };
    await withWork(async () => {
      const execution = runWithRequester(() => pdfTool.execute("policy", args));
      if (scenario === "permitted fallback") {
        await expect(execution).resolves.toMatchObject({
          content: textContent("Allowed PDF answer."),
        });
        expect(completeMock).toHaveBeenCalledOnce();
      } else {
        await expect(execution).rejects.toThrow();
        expect(completeMock).not.toHaveBeenCalled();
      }
      if (scenario === "denied override") {
        expect(loadSpy).not.toHaveBeenCalled();
        expect(preparedRuntime.acquireAgentRunPreparedModelRuntime).not.toHaveBeenCalled();
      }
    });
    expect(sourceHolds).toBe(0);
  },
);

it.each(["runtime acquisition", "model resolution"])(
  "forwards cancellation to %s before provider work starts",
  async (stage) => {
    await stubPdfToolInfra({ provider: "openai" });
    const cancelled = new Error("PDF runtime cancelled");
    const started = createDeferredCore<AbortSignal | undefined>();
    const pending = createDeferredCore<never>();
    const waitForCancellation = (abortSignal?: AbortSignal) => {
      started.resolve(abortSignal);
      abortSignal?.addEventListener("abort", () => pending.reject(cancelled), { once: true });
      return pending.promise;
    };
    if (stage === "runtime acquisition") {
      vi.mocked(preparedRuntime.acquireAgentRunPreparedModelRuntime).mockImplementationOnce(
        (_input, options) => waitForCancellation(options?.abortSignal),
      );
    } else {
      vi.spyOn(modelResolution, "resolveModelAsync").mockImplementationOnce(
        (_provider, _model, _agentDir, _cfg, options) => waitForCancellation(options?.abortSignal),
      );
    }
    const pdfTool = tool({ config: pdfConfig(OPENAI) });
    const controller = new AbortController();
    const execution = pdfTool.execute(
      "t1",
      { prompt: "summarize", pdf: "/tmp/a.pdf" },
      controller.signal,
    );
    const assertion =
      stage === "runtime acquisition"
        ? expect(execution).rejects.toMatchObject({
            name: "AbortError",
            message: cancelled.message,
            cause: cancelled,
          })
        : expect(execution).rejects.toBe(cancelled);
    try {
      expect(await started.promise).toBe(controller.signal);
      controller.abort(cancelled);
      await assertion;
      expect(completeMock).not.toHaveBeenCalled();
    } finally {
      controller.abort(cancelled);
      pending.reject(cancelled);
      await assertion;
    }
  },
);
