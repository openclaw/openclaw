import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { jsonResponse } from "openclaw/plugin-sdk/test-env";
import { oversizedJsonResponse } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildComfyConfig,
  buildLegacyComfyConfig,
  fetchGuardJson,
  fetchGuardResponse,
  mockComfyProviderApiKey,
  parseComfyJsonBody,
  registerComfyProviders,
} from "./test-helpers.js";
import { listComfyImageModelCatalog } from "./workflow-runtime.js";

const randomIntMock = vi.hoisted(() => vi.fn<(max: number) => number>());
const cryptoFixture = vi.hoisted(() => ({
  realRandomInt: undefined as ((max: number) => number) | undefined,
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  cryptoFixture.realRandomInt = actual.randomInt;
  return { ...actual, randomInt: randomIntMock.mockImplementation(actual.randomInt) };
});

type FetchWithSsrFGuard = (typeof import("openclaw/plugin-sdk/ssrf-runtime"))["fetchWithSsrFGuard"];

const { fetchWithSsrFGuardMock, ssrfGuardState } = vi.hoisted(() => ({
  fetchWithSsrFGuardMock: vi.fn(),
  ssrfGuardState: {} as { actual?: FetchWithSsrFGuard },
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  ssrfGuardState.actual = actual.fetchWithSsrFGuard;
  return { ...actual, fetchWithSsrFGuard: fetchWithSsrFGuardMock };
});

const comfyProviders = registerComfyProviders();
const localOrigin = "http://comfyui:8188";
const privateOrigin = "https://private-comfy.example.com";
const localDns = { comfyui: "10.0.0.25" };
const privateDns = { "private-comfy.example.com": "10.0.0.25" };
const privateCloud = {
  baseUrl: privateOrigin,
  mode: "cloud",
  apiKey: "comfy-test-key",
  allowPrivateNetwork: true,
};

type RealGuardParams = Parameters<FetchWithSsrFGuard>[0];
type RealComfyFetchOptions = {
  dns: Record<string, string>;
  redirectLocation?: string;
};

function fetchRequest(call: number): RealGuardParams {
  const request = fetchWithSsrFGuardMock.mock.calls[call - 1]?.[0] as RealGuardParams | undefined;
  if (!request) {
    throw new Error(`expected Comfy fetch call ${call}`);
  }
  return request;
}

const parseJsonBody = (call: number) => parseComfyJsonBody(fetchWithSsrFGuardMock, call);

function mockLocalImageResponses(promptId = "local-prompt-1", body = "png-data") {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: promptId }))
    .mockResolvedValueOnce(fetchGuardJson(generatedHistory(promptId)))
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from(body), "image/png"));
}

function workflow(text = "", nodes: Record<string, unknown> = {}) {
  return { "6": { inputs: { text } }, "9": { inputs: {} }, ...nodes };
}

function testWorkflowConfig(config: Record<string, unknown> = {}) {
  return { workflow: workflow(), promptNodeId: "6", outputNodeId: "9", ...config };
}

type ImageRequest = Parameters<typeof comfyProviders.image.generateImage>[0];
function generateImage(
  config: Record<string, unknown> = {},
  prompt = "draw a lobster",
  options: Partial<ImageRequest> = {},
) {
  return comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt,
    cfg: buildComfyConfig(testWorkflowConfig(config)),
    ...options,
  });
}

function generatedHistory(promptId: string) {
  return { [promptId]: { outputs: { "9": { images: [{ filename: "generated.png" }] } } } };
}

function installRealComfyFetchGuard(options: RealComfyFetchOptions) {
  vi.stubEnv("OPENCLAW_PROXY_ACTIVE", undefined);
  vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", undefined);

  const promptId = "job";
  const fetchUrls: string[] = [];
  const lookupFn: NonNullable<RealGuardParams["lookupFn"]> = async (hostname) => {
    const address = options.dns[hostname] ?? "93.184.216.34";
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  };
  const fetchImpl: NonNullable<RealGuardParams["fetchImpl"]> = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    fetchUrls.push(url);
    const parsed = new URL(url);
    const responses: Record<string, unknown> = {
      "/prompt": { prompt_id: promptId },
      "/api/prompt": { prompt_id: promptId },
      [`/api/job/${promptId}/status`]: { status: "completed" },
      [`/history/${promptId}`]: generatedHistory(promptId),
      [`/api/history_v2/${promptId}`]: generatedHistory(promptId),
    };
    if (parsed.pathname in responses) {
      return jsonResponse(responses[parsed.pathname]);
    }
    if (["/view", "/api/view"].includes(parsed.pathname) && options.redirectLocation) {
      return new Response(null, {
        status: 302,
        headers: { location: options.redirectLocation },
      });
    }
    return fetchGuardResponse("png-data", "image/png").response;
  };

  const actualFetchWithSsrFGuard = ssrfGuardState.actual;
  if (!actualFetchWithSsrFGuard) {
    throw new Error("expected actual SSRF guard");
  }
  fetchWithSsrFGuardMock.mockImplementation((params) =>
    actualFetchWithSsrFGuard({ ...params, fetchImpl, lookupFn }),
  );
  return { fetchUrls };
}

beforeEach(() => {
  fetchWithSsrFGuardMock.mockReset();
  vi.clearAllMocks();
  // vi.restoreAllMocks() in afterEach strips implementations from plain vi.fn
  // mocks, so the crypto.randomInt pass-through must be re-established per test
  // or seed injection silently produces undefined.
  if (cryptoFixture.realRandomInt) {
    randomIntMock.mockImplementation(cryptoFixture.realRandomInt);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  ["legacy", buildLegacyComfyConfig(testWorkflowConfig())],
  [
    "cloud env SecretRef",
    buildComfyConfig({
      mode: "cloud",
      apiKey: { source: "env", provider: "default", id: "COMFY_TEST_API_KEY" },
      image: testWorkflowConfig(),
    }),
  ],
] as const)("recognizes %s workflow configuration", async (_name, cfg) => {
  vi.stubEnv("COMFY_TEST_API_KEY", "comfy-secret-ref-key");
  expect(await comfyProviders.image.isConfiguredAsync?.({ cfg })).toBe(true);
});

it.each([
  [
    { completed: true, status_str: "success" },
    "Comfy workflow local-prompt-1 completed without image outputs",
  ],
  [
    {
      completed: false,
      status_str: "error",
      messages: [["execution_error", { exception_message: "Missing checkpoint" }]],
    },
    "Comfy workflow failed: Missing checkpoint",
  ],
] as const)("reports terminal local history %j after one lookup", async (status, error) => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "local-prompt-1" }))
    .mockResolvedValueOnce(fetchGuardJson({ "local-prompt-1": { status, outputs: {} } }));

  await expect(generateImage({ timeoutMs: 1_000 })).rejects.toThrow(error);
  expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(2);
});

it.each([
  ["missing env", { source: "env", provider: "default", id: "COMFY_HEADER_MISSING" }, false],
  ["file ref", { source: "file", provider: "comfyfile", id: "value" }, true],
])("checks %s header availability for every capability", async (_label, header, configured) => {
  vi.stubEnv("COMFY_HEADER_MISSING", undefined);
  for (const capability of ["image", "video", "music"] as const) {
    const cfg = buildComfyConfig({
      [capability]: testWorkflowConfig(),
      headers: { Authorization: header },
    });
    expect(await comfyProviders[capability].isConfiguredAsync?.({ cfg })).toBe(configured);
  }
});

it("injects a fresh custom seed without mutating the workflow", async () => {
  randomIntMock.mockReturnValueOnce(0).mockReturnValueOnce(2 ** 48 - 2);
  mockLocalImageResponses("seed-prompt-1");
  mockLocalImageResponses("seed-prompt-2");

  const originalWorkflow = workflow("", { "4": { inputs: { seed: 0 } } });
  const cfg = buildComfyConfig(
    testWorkflowConfig({
      workflow: structuredClone(originalWorkflow),
      seedNodeId: "4",
      seedInputName: "noise_seed",
    }),
  );

  await generateImage({}, "first", { cfg });
  await generateImage({}, "second", { cfg });

  expect(parseJsonBody(1)).toMatchObject({ prompt: { "4": { inputs: { noise_seed: 0 } } } });
  expect(parseJsonBody(4)).toMatchObject({
    prompt: { "4": { inputs: { noise_seed: 2 ** 48 - 2 } } },
  });
  expect(cfg.plugins?.entries?.comfy?.config?.workflow).toEqual(originalWorkflow);
});

it.each([
  ["comfyui", "cloud", false, false, "10.0.0.25"],
  ["images.example.com", "local", false, false, "10.0.0.25"],
  ["comfy.private.example.com", "local", false, true, "169.254.169.254"],
  ["comfyui", "local", true, false, "10.0.0.25"],
  ["comfy.private.example.com", "local", true, true, "10.0.0.25"],
] as const)(
  "%s %s allowed=%s private=%s address=%s",
  async (host, mode, allowed, privateNetwork, address) => {
    const baseUrl = `http://${host}:8188`;
    const harness = installRealComfyFetchGuard({ dns: { [host]: address } });
    const result = generateImage({
      baseUrl,
      mode,
      ...(privateNetwork ? { allowPrivateNetwork: true } : {}),
      ...(mode === "cloud" ? { apiKey: "comfy-test-key" } : {}),
    });
    const submitUrl = `${baseUrl}${mode === "cloud" ? "/api" : ""}/prompt`;
    if (allowed) {
      expect((await result).images[0]?.buffer).toEqual(Buffer.from("png-data"));
      expect(harness.fetchUrls).toContain(submitUrl);
    } else {
      await expect(result).rejects.toThrow(
        "Blocked: resolves to private/internal/special-use IP address",
      );
      expect(harness.fetchUrls).toEqual([]);
    }
    expect(fetchRequest(1).url).toBe(submitUrl);
  },
);

it.each([
  [
    localOrigin,
    "http://assets.comfyui:8188/generated.png",
    { comfyui: "10.0.0.25", "assets.comfyui": "10.0.0.26" },
    "Blocked",
    false,
  ],
  [localOrigin, "http://comfyui:8288/generated.png", localDns, "Blocked", false],
  [
    "https://comfy.example.com",
    "https://cdn.example.com/generated.png",
    { "comfy.example.com": "93.184.216.34", "cdn.example.com": "93.184.216.35" },
    "Blocked hostname (not in allowlist)",
    false,
  ],
  [
    privateOrigin,
    "http://other-private.example.com/generated.png",
    { "private-comfy.example.com": "10.0.0.25", "other-private.example.com": "10.0.0.26" },
    "Blocked",
    true,
  ],
  [privateOrigin, "http://169.254.169.254/latest/meta-data", privateDns, "Blocked", true],
  [
    privateOrigin,
    "https://cdn.example.com/generated.png",
    { ...privateDns, "cdn.example.com": "93.184.216.34" },
    undefined,
    true,
  ],
] as const)(
  "checks redirect from %s to %s",
  async (baseUrl, redirectLocation, dns, error, cloud) => {
    const harness = installRealComfyFetchGuard({ dns, redirectLocation });
    const result = generateImage(cloud ? privateCloud : { baseUrl });
    if (error) {
      await expect(result).rejects.toThrow(error);
      expect(harness.fetchUrls).not.toContain(redirectLocation);
    } else {
      expect((await result).images[0]?.buffer).toEqual(Buffer.from("png-data"));
      expect(harness.fetchUrls).toContain(redirectLocation);
    }
  },
);

it("caps oversized local workflow timeouts", async () => {
  let monotonicNow = 0;
  vi.spyOn(performance, "now").mockImplementation(() => monotonicNow);
  fetchWithSsrFGuardMock.mockImplementation(async () => {
    const call = fetchWithSsrFGuardMock.mock.calls.length;
    if (call >= 2) {
      monotonicNow = MAX_TIMER_TIMEOUT_MS + 1;
    }
    return call === 1
      ? fetchGuardJson({ prompt_id: "local-prompt-1" })
      : fetchGuardJson({ "local-prompt-1": { outputs: {} } });
  });

  await expect(generateImage({ timeoutMs: Number.MAX_SAFE_INTEGER })).rejects.toThrow(
    "Comfy workflow did not finish within 2147000s",
  );
  expect(fetchRequest(1).timeoutMs).toBe(MAX_TIMER_TIMEOUT_MS);
  expect(fetchRequest(2).timeoutMs).toBe(MAX_TIMER_TIMEOUT_MS);
});

it("keeps generated image downloads above the configured media cap", async () => {
  mockLocalImageResponses("local-prompt-1", "over-cap");

  const result = await generateImage({}, "draw a lobster", {
    cfg: {
      ...buildComfyConfig(testWorkflowConfig()),
      agents: { defaults: { mediaMaxMb: 0.000001 } },
    } as never,
  });
  expect(result.images[0]?.buffer.toString()).toBe("over-cap");
});

it("reports malformed local workflow submit JSON as a provider error", async () => {
  const release = vi.fn(async () => {});
  const { response } = fetchGuardResponse("{ nope", "application/json");
  fetchWithSsrFGuardMock.mockResolvedValueOnce({ response, release });

  await expect(generateImage()).rejects.toThrow(
    "Comfy workflow submit failed: malformed JSON response",
  );
  expect(release).toHaveBeenCalledTimes(1);
});

it("bounds oversized local workflow submit responses and releases the request", async () => {
  const release = vi.fn(async () => {});
  const streamed = oversizedJsonResponse({ chunkCount: 32, chunkSize: 1024 * 1024 });
  fetchWithSsrFGuardMock.mockResolvedValueOnce({ response: streamed.response, release });

  await expect(generateImage()).rejects.toThrow(
    "Comfy workflow submit failed: JSON response exceeds 16777216 bytes",
  );
  expect(streamed.wasCanceled()).toBe(true);
  expect(streamed.getReadCount()).toBeLessThan(32);
  expect(release).toHaveBeenCalledTimes(1);
});

it("uploads reference images for local edit workflows", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(fetchGuardJson({ name: "upload.png" }));
  mockLocalImageResponses();

  await generateImage(
    {
      workflow: workflow("", { "7": { inputs: { image: "" } } }),
      inputImageNodeId: "7",
    },
    "turn this into a poster",
    {
      inputImages: [
        { buffer: Buffer.from("source"), mimeType: "image/png", fileName: "source.png" },
      ],
    },
  );

  const uploadRequest = fetchRequest(1);
  expect(uploadRequest).toMatchObject({
    url: "http://127.0.0.1:8188/upload/image",
    init: { method: "POST" },
  });
  const uploadForm = uploadRequest?.init?.body;
  if (!(uploadForm instanceof FormData)) {
    throw new Error("expected Comfy upload request body to be FormData");
  }
  expect((uploadForm.get("image") as File).name).toBe("source.png");
  expect([uploadForm.get("type"), uploadForm.get("overwrite")]).toEqual(["input", "true"]);
  expect(parseJsonBody(2)).toEqual({
    prompt: workflow("turn this into a poster", { "7": { inputs: { image: "upload.png" } } }),
  });
});

it("inserts the uploaded name into a legacy slot node without an image input", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(fetchGuardJson({ name: "upload.png" }));
  mockLocalImageResponses();

  await generateImage(
    {
      workflow: workflow("", { "7": { inputs: { text: "" } } }),
      inputImageNodeId: "7",
    },
    "turn this into a poster",
    {
      inputImages: [
        { buffer: Buffer.from("source"), mimeType: "image/png", fileName: "source.png" },
      ],
    },
  );

  expect(parseJsonBody(2)).toEqual({
    prompt: workflow("turn this into a poster", {
      "7": { inputs: { text: "", image: "upload.png" } },
    }),
  });
});

it("rejects a legacy slot pointing at a missing node before network work", async () => {
  await expect(
    generateImage({ inputImageNodeId: "99" }, "missing node", {
      inputImages: [{ buffer: Buffer.from("fixture"), mimeType: "image/png" }],
    }),
  ).rejects.toThrow('missing node "99"');
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("uses cloud endpoints, auth headers, and partner-node extra_data", async () => {
  vi.stubEnv("COMFY_API_KEY", "stale-env-key");
  mockComfyProviderApiKey("profile-key");
  installRealComfyFetchGuard({ dns: {} });

  const result = await generateImage({ mode: "cloud" }, "cloud workflow prompt");

  const submitRequest = fetchRequest(1);
  expect(submitRequest.url).toBe("https://cloud.comfy.org/api/prompt");
  const submitHeaders = new Headers(submitRequest?.init?.headers);
  expect(submitHeaders.get("x-api-key")).toBe("profile-key");
  expect(parseJsonBody(1)).toEqual({
    prompt: workflow("cloud workflow prompt"),
    extra_data: { api_key_comfy_org: "profile-key" },
  });

  expect([2, 3, 4].map((call) => fetchRequest(call).url)).toEqual([
    "https://cloud.comfy.org/api/job/job/status",
    "https://cloud.comfy.org/api/history_v2/job",
    "https://cloud.comfy.org/api/view?filename=generated.png&subfolder=&type=output",
  ]);
  expect(result.metadata).toEqual({ promptId: "job", outputNodeIds: ["9"] });
});

function generateWithEditConfig(edit: Record<string, unknown>, model = "workflow") {
  return comfyProviders.image.generateImage({
    provider: "comfy",
    model,
    prompt: "edit fixture",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit,
      },
    }),
    inputImages: [
      {
        buffer: Buffer.from("synthetic-source"),
        mimeType: "image/png",
        fileName: "source.png",
      },
    ],
  });
}

function mockMultiEditResponses(uploadCount: number, promptId: string, outputNodeId = "99") {
  for (let index = 0; index < uploadCount; index += 1) {
    fetchWithSsrFGuardMock.mockResolvedValueOnce(
      fetchGuardJson({ name: `server-${index + 1}.png` }),
    );
  }
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: promptId }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        [promptId]: {
          outputs: {
            [outputNodeId]: { images: [{ filename: "edited.png", type: "output" }] },
          },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("edited-data"), "image/png"));
}

it("advertises per-graph reference limits and rejects eleven before fetch", async () => {
  const tenSlotProviders = registerComfyProviders(
    buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit: {
          workflow: {
            "16": { inputs: { text: "" } },
            ...Object.fromEntries(
              Array.from({ length: 10 }, (_, index) => [
                String(20 + index),
                { inputs: { image: "" } },
              ]),
            ),
            "99": { inputs: {} },
          },
          promptNodeId: "16",
          inputImageNodeIds: Array.from({ length: 10 }, (_, index) => String(20 + index)),
          outputNodeId: "99",
        },
      },
    }),
  );
  expect(tenSlotProviders.image.capabilities.edit.maxInputImages).toBe(10);

  await expect(
    tenSlotProviders.image.generateImage({
      provider: "comfy",
      model: "workflow",
      prompt: "too many references",
      cfg: buildComfyConfig(testWorkflowConfig()),
      inputImages: Array.from({ length: 11 }, (_, index) => ({
        buffer: Buffer.from(`fixture-${index}`),
        mimeType: "image/png",
      })),
    }),
  ).rejects.toThrow("at most 10 reference images");
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("advertises configured named models with per-model reference limits", async () => {
  const cfg = buildComfyConfig({
    image: {
      generate: testWorkflowConfig(),
      edit: {
        workflow: {
          "16": { inputs: { text: "" } },
          "20": { inputs: { image: "" } },
          "21": { inputs: { image: "" } },
          "99": { inputs: {} },
        },
        promptNodeId: "16",
        inputImageNodeIds: ["20", "21"],
        outputNodeId: "99",
      },
    },
    models: {
      "example-editor": {
        workflow: {
          "104": { inputs: { text: "" } },
          "30": { inputs: { image: "" } },
          "9": { inputs: {} },
        },
        promptNodeId: "104",
        inputImageNodeIds: ["30"],
        outputNodeId: "9",
      },
      "example-t2i": {
        workflow: { "104": { inputs: { text: "" } }, "9": { inputs: {} } },
        promptNodeId: "104",
        outputNodeId: "9",
      },
    },
  });
  const providers = registerComfyProviders(cfg);
  expect(providers.image.models).toEqual(["workflow", "example-editor", "example-t2i"]);
  expect(providers.image.capabilities.edit.maxInputImages).toBe(2);
  expect(providers.image.capabilitiesByModel?.["example-editor"]?.edit).toMatchObject({
    enabled: true,
    maxInputImages: 1,
  });
  expect(providers.image.capabilitiesByModel?.["example-t2i"]?.edit).toMatchObject({
    enabled: false,
  });
  expect(providers.music.models).toEqual(["workflow"]);
  expect(providers.video.models).toEqual(["workflow"]);

  const registration = providers.modelCatalogProviders.find(
    (entry) => entry.provider === "comfy" && entry.kinds.includes("image_generation"),
  );
  expect(registration).toBeDefined();
  expect(registration?.liveCatalog).toBe(listComfyImageModelCatalog);
  const rows = await listComfyImageModelCatalog({ config: cfg });
  expect(rows.map((entry) => [entry.model, entry.modes])).toEqual([
    ["workflow", ["generate", "edit"]],
    ["example-editor", ["generate", "edit"]],
    ["example-t2i", ["generate"]],
  ]);
  for (const entry of rows) {
    expect(entry.kind).toBe("image_generation");
    expect(entry.source).toBe("live");
  }
  expect(rows[0]).toMatchObject({ default: true });
});

it("selects the generation workflow for zero references without uploading", async () => {
  mockLocalImageResponses("generation-overlay");
  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "zero refs",
    cfg: buildComfyConfig({
      image: {
        generate: {
          workflow: { "6": { inputs: { text: "" } }, "9": { inputs: {} } },
          promptNodeId: "6",
          outputNodeId: "9",
        },
        edit: {
          workflow: {
            "16": { inputs: { text: "" } },
            "20": { inputs: { image: "" } },
            "99": { inputs: {} },
          },
          promptNodeId: "16",
          inputImageNodeIds: ["20"],
          outputNodeId: "99",
        },
      },
    }),
  });

  expect(fetchRequest(1).url).toBe("http://127.0.0.1:8188/prompt");
  expect(parseJsonBody(1)).toEqual({
    prompt: {
      "6": { inputs: { text: "zero refs" } },
      "9": { inputs: {} },
    },
  });
});

it.each([1, 3, 10])("selects the edit workflow and maps %i ordered uploads", async (count) => {
  mockMultiEditResponses(count, `multi-edit-${count}`);

  const nodeIds = Array.from({ length: count }, (_, index) => String(20 + index));
  const editNodes = Object.fromEntries(
    nodeIds.map((nodeId) => [nodeId, { inputs: { image: "" } }]),
  );
  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "combine references",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit: {
          workflow: {
            "16": { inputs: { prompt: "" } },
            ...editNodes,
            "99": { inputs: {} },
          },
          promptNodeId: "16",
          promptInputName: "prompt",
          inputImageNodeIds: nodeIds,
          outputNodeId: "99",
        },
      },
    }),
    inputImages: Array.from({ length: count }, (_, index) => ({
      buffer: Buffer.from(`fixture-${index}`),
      mimeType: "image/png",
      fileName: `private-${index}.png`,
    })),
  });

  const submit = parseJsonBody(count + 1).prompt as Record<
    string,
    { inputs: Record<string, unknown> }
  >;
  expect(submit["16"]?.inputs.prompt).toBe("combine references");
  expect(submit["6"]).toBeUndefined();
  expect(nodeIds.map((nodeId) => submit[nodeId]?.inputs.image)).toEqual(
    Array.from({ length: count }, (_, index) => `server-${index + 1}.png`),
  );
  expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(count + 3);
});

it.each([1, 3, 10])(
  "binds only %i supplied references into a ten-slot bindings edit graph",
  async (count) => {
    for (let index = 0; index < count; index += 1) {
      fetchWithSsrFGuardMock.mockResolvedValueOnce(
        fetchGuardJson({ name: `ref-${index + 1}.png` }),
      );
    }
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(fetchGuardJson({ prompt_id: `bindings-edit-${count}` }))
      .mockResolvedValueOnce(
        fetchGuardJson({
          [`bindings-edit-${count}`]: {
            outputs: { "99": { images: [{ filename: "edited.png", type: "output" }] } },
          },
        }),
      )
      .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("edited-data"), "image/png"));

    const bindings = Array.from({ length: 10 }, (_, index) => ({
      nodeId: String(20 + index),
      targetInputName: `images.image_${index + 1}`,
    }));
    const sourceNodes = Object.fromEntries(
      bindings.map((binding) => [
        binding.nodeId,
        { inputs: { image: "placeholder-do-not-load.png" } },
      ]),
    );
    const targetInputs = Object.fromEntries(
      bindings.map((binding) => [binding.targetInputName, [binding.nodeId, 0]]),
    );

    await comfyProviders.image.generateImage({
      provider: "comfy",
      model: "workflow",
      prompt: "compose supplied refs",
      cfg: buildComfyConfig({
        image: {
          generate: testWorkflowConfig(),
          edit: {
            workflow: {
              "16": { inputs: { text: "", ...targetInputs } },
              ...sourceNodes,
              "99": { inputs: {} },
            },
            promptNodeId: "16",
            inputImageBindings: bindings,
            outputNodeId: "99",
          },
        },
      }),
      inputImages: Array.from({ length: count }, (_, index) => ({
        buffer: Buffer.from(`fixture-${index}`),
        mimeType: "image/png",
      })),
    });

    const submitted = parseJsonBody(count + 1).prompt as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    expect(submitted["16"]?.inputs.text).toBe("compose supplied refs");
    for (let index = 0; index < 10; index += 1) {
      const binding = bindings[index]!;
      const targetValue = submitted["16"]?.inputs[binding.targetInputName];
      if (index < count) {
        expect(targetValue).toEqual([binding.nodeId, 0]);
        expect(submitted[binding.nodeId]?.inputs.image).toBe(`ref-${index + 1}.png`);
      } else {
        expect(targetValue).toEqual([binding.nodeId, 0]);
        expect(submitted[binding.nodeId]?.inputs.image).toBe("placeholder-do-not-load.png");
      }
    }
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(count + 3);
  },
);

it("keeps binding targets intact on text-only requests", async () => {
  mockLocalImageResponses("text-only-bindings");
  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "no references",
    cfg: buildComfyConfig({
      image: {
        workflow: {
          "6": { inputs: { text: "", images_image_1: ["20", 0] } },
          "20": { inputs: { image: "original.png" } },
          "9": { inputs: {} },
        },
        promptNodeId: "6",
        inputImageBindings: [{ nodeId: "20", targetInputName: "images_image_1" }],
        outputNodeId: "9",
      },
    }),
  });

  const submitted = parseJsonBody(1).prompt as Record<string, { inputs: Record<string, unknown> }>;
  expect(submitted["6"]?.inputs.images_image_1).toEqual(["20", 0]);
  expect(submitted["20"]?.inputs.image).toBe("original.png");
});

it("reuses the last uploaded reference in unused LoadImage slots", async () => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ name: "first.png" }))
    .mockResolvedValueOnce(fetchGuardJson({ name: "second.png" }))
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "slot-reuse" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "slot-reuse": {
          outputs: { "99": { images: [{ filename: "edited.png", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("edited-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "compose two refs into three slots",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit: {
          workflow: {
            "16": { inputs: { text: "" } },
            "20": { class_type: "LoadImage", inputs: { image: "" } },
            "21": { class_type: "LoadImage", inputs: { image: "" } },
            "22": { class_type: "LoadImage", inputs: { image: "" } },
            "99": { inputs: {} },
          },
          promptNodeId: "16",
          inputImageNodeIds: ["20", "21", "22"],
          outputNodeId: "99",
        },
      },
    }),
    inputImages: [1, 2].map((index) => ({
      buffer: Buffer.from(`fixture-${index}`),
      mimeType: "image/png",
    })),
  });

  const submitted = parseJsonBody(3).prompt as Record<string, { inputs: Record<string, unknown> }>;
  expect(submitted["20"]?.inputs.image).toBe("first.png");
  expect(submitted["21"]?.inputs.image).toBe("second.png");
  expect(submitted["22"]?.inputs.image).toBe("second.png");
});

it("rejects too-short multi-reference mappings before network work", async () => {
  await expect(
    comfyProviders.image.generateImage({
      provider: "comfy",
      model: "workflow",
      prompt: "combine references",
      cfg: buildComfyConfig({
        image: {
          generate: testWorkflowConfig(),
          edit: {
            workflow: {
              "6": { inputs: { text: "" } },
              "7": { inputs: { image: "" } },
              "9": { inputs: {} },
            },
            promptNodeId: "6",
            inputImageNodeIds: ["7"],
            outputNodeId: "9",
          },
        },
      }),
      inputImages: [1, 2, 3].map((index) => ({
        buffer: Buffer.from(`fixture-${index}`),
        mimeType: "image/png",
      })),
    }),
  ).rejects.toThrow("inputImageNodeIds must contain at least 3 node IDs");
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("requires reference slots for edit requests before network work", async () => {
  await expect(
    comfyProviders.image.generateImage({
      provider: "comfy",
      model: "workflow",
      prompt: "edit without slots",
      cfg: buildComfyConfig(testWorkflowConfig()),
      inputImages: [{ buffer: Buffer.from("fixture"), mimeType: "image/png" }],
    }),
  ).rejects.toThrow("inputImageNodeIds must contain at least 1 node ID");
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it.each([
  {
    label: "missing source node",
    workflow: { "16": { inputs: { text: "" } }, "99": { inputs: {} } },
    bindings: [{ nodeId: "20", targetInputName: "images.image_1" }],
    error: 'missing node "20"',
  },
  {
    label: "missing source input",
    workflow: {
      "16": { inputs: { text: "" } },
      "20": { inputs: {} },
      "99": { inputs: {} },
    },
    bindings: [{ nodeId: "20", targetInputName: "images.image_1" }],
    error: 'source node "20" is missing input "image"',
  },
  {
    label: "missing target node",
    workflow: {
      "16": { inputs: { text: "" } },
      "20": { inputs: { image: "" } },
      "99": { inputs: {} },
    },
    bindings: [{ nodeId: "20", targetNodeId: "17", targetInputName: "images.image_1" }],
    error: 'missing node "17"',
  },
  {
    label: "target without inputs",
    workflow: {
      "16": { inputs: { text: "" } },
      "17": {},
      "20": { inputs: { image: "" } },
      "99": { inputs: {} },
    },
    bindings: [{ nodeId: "20", targetNodeId: "17", targetInputName: "images.image_1" }],
    error: 'node "17" is missing an inputs object',
  },
])(
  "rejects $label bindings before network work",
  async ({ workflow: workflowConfig, bindings, error }) => {
    await expect(
      generateWithEditConfig({
        workflow: workflowConfig,
        promptNodeId: "16",
        inputImageBindings: bindings,
        outputNodeId: "99",
      }),
    ).rejects.toThrow(error);
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  },
);

it.each([
  {
    label: "duplicate effective source",
    bindings: [
      { nodeId: "20", targetInputName: "images.image_1" },
      { nodeId: "20", inputName: "image", targetInputName: "images.image_2" },
    ],
    error: "duplicates an effective source binding",
  },
  {
    label: "duplicate effective target",
    bindings: [
      { nodeId: "20", targetInputName: "images.image_1" },
      { nodeId: "21", targetNodeId: "16", targetInputName: "images.image_1" },
    ],
    error: "duplicates an effective target binding",
  },
])("rejects $label before network work", async ({ bindings, error }) => {
  await expect(
    generateWithEditConfig({
      workflow: {
        "16": { inputs: { text: "" } },
        "20": { inputs: { image: "" } },
        "21": { inputs: { image: "" } },
        "99": { inputs: {} },
      },
      promptNodeId: "16",
      inputImageBindings: bindings,
      outputNodeId: "99",
    }),
  ).rejects.toThrow(error);
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it.each([
  { label: "non-array", value: "7" },
  { label: "empty", value: [] },
  { label: "non-string entry", value: ["7", 8] },
  { label: "empty string entry", value: [""] },
  { label: "more than ten entries", value: Array.from({ length: 11 }, (_, i) => String(i)) },
])("rejects malformed inputImageNodeIds ($label) before network", async ({ value }) => {
  await expect(
    generateWithEditConfig({
      workflow: {
        "6": { inputs: { text: "" } },
        "7": { inputs: { image: "" } },
        "9": { inputs: {} },
      },
      promptNodeId: "6",
      inputImageNodeIds: value,
      outputNodeId: "9",
    }),
  ).rejects.toThrow("inputImageNodeIds");
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("rejects an invalid upload type before network work", async () => {
  await expect(
    generateWithEditConfig({
      workflow: {
        "6": { inputs: { text: "" } },
        "7": { inputs: { image: "" } },
        "9": { inputs: {} },
      },
      promptNodeId: "6",
      inputImageNodeId: "7",
      inputImageUploadType: "temporary",
      outputNodeId: "9",
    }),
  ).rejects.toThrow('inputImageUploadType must be either "input" or "temp"');
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("rejects upload responses with unsafe or inconsistent metadata", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(fetchGuardJson({ name: "safe.png", type: "temp" }));
  await expect(
    generateWithEditConfig({
      workflow: {
        "6": { inputs: { text: "" } },
        "7": { inputs: { image: "" } },
        "9": { inputs: {} },
      },
      promptNodeId: "6",
      inputImageNodeId: "7",
      outputNodeId: "9",
    }),
  ).rejects.toThrow('type must match requested type "input"');
  expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(1);

  fetchWithSsrFGuardMock.mockResolvedValueOnce(fetchGuardJson({ name: "../escape.png" }));
  await expect(
    generateWithEditConfig({
      workflow: {
        "6": { inputs: { text: "" } },
        "7": { inputs: { image: "" } },
        "9": { inputs: {} },
      },
      promptNodeId: "6",
      inputImageNodeId: "7",
      outputNodeId: "9",
    }),
  ).rejects.toThrow("unsafe filename");
  expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(2);
});

it("uploads temp references with unique opaque names and injects annotated paths", async () => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(
      fetchGuardJson({ name: "first.png", subfolder: "session-a", type: "temp" }),
    )
    .mockResolvedValueOnce(fetchGuardJson({ name: "second.png", type: "temp" }))
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "temp-edit" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "temp-edit": {
          outputs: { "9": { images: [{ filename: "edited.png", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("edited-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "temp refs",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit: {
          workflow: {
            "6": { inputs: { text: "" } },
            "7": { inputs: { image: "" } },
            "8": { inputs: { image: "" } },
            "9": { inputs: {} },
          },
          promptNodeId: "6",
          inputImageNodeIds: ["7", "8"],
          inputImageUploadType: "temp",
          outputNodeId: "9",
        },
      },
    }),
    inputImages: [1, 2].map((index) => ({
      buffer: Buffer.from(`fixture-${index}`),
      mimeType: "image/png",
      fileName: "same-private-name.png",
    })),
  });

  const forms = [fetchRequest(1).init?.body, fetchRequest(2).init?.body];
  expect(forms.every((form) => form instanceof FormData)).toBe(true);
  expect(forms.map((form) => (form as FormData).get("type"))).toEqual(["temp", "temp"]);
  const uploadNames = forms.map((form) => ((form as FormData).get("image") as File).name);
  expect(uploadNames[0]).not.toBe(uploadNames[1]);
  expect(uploadNames).not.toContain("same-private-name.png");
  expect(parseJsonBody(3)).toMatchObject({
    prompt: {
      "7": { inputs: { image: "session-a/first.png [temp]" } },
      "8": { inputs: { image: "second.png [temp]" } },
    },
  });
});

it("treats an edit-only image workflow as configured", async () => {
  expect(
    await comfyProviders.image.isConfiguredAsync?.({
      cfg: buildComfyConfig({
        image: {
          edit: {
            workflow: {
              "16": { inputs: { text: "" } },
              "20": { inputs: { image: "" } },
              "99": { inputs: {} },
            },
            promptNodeId: "16",
            inputImageBindings: [{ nodeId: "20", targetInputName: "images.image_1" }],
            outputNodeId: "99",
          },
        },
      }),
    }),
  ).toBe(true);
});

it("keeps a base image.edit mapping from leaking into a per-model edit request", async () => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ name: "up1.png", type: "temp" }))
    .mockResolvedValueOnce(fetchGuardJson({ name: "up2.png", type: "temp" }))
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "per-model-edit" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "per-model-edit": {
          outputs: { "16": { images: [{ filename: "out.png", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("png-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "comfy/example-editor",
    prompt: "combine the refs",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit: {
          workflow: {
            "4": { inputs: { prompt: "" } },
            "11": { inputs: { image: "" } },
            "12": { inputs: { image: "" } },
            "8": { inputs: {} },
          },
          promptNodeId: "4",
          inputImageUploadType: "temp",
          inputImageBindings: [
            { nodeId: "11", targetInputName: "images.image_1" },
            { nodeId: "12", targetInputName: "images.image_2" },
          ],
          outputNodeId: "8",
        },
      },
      models: {
        "example-editor": {
          workflow: {
            "104": { inputs: { text: "" } },
            "107": { inputs: { seed: 1 } },
            "9": { inputs: {} },
          },
          promptNodeId: "104",
          seedNodeId: "107",
          outputNodeId: "9",
          edit: {
            workflow: {
              "8": { inputs: { image: "" } },
              "9": { inputs: { image: "" } },
              "10": { inputs: { prompt: "" } },
              "14": { inputs: { seed: 1 } },
              "16": { inputs: {} },
            },
            promptNodeId: "10",
            promptInputName: "prompt",
            seedNodeId: "14",
            seedInputName: "seed",
            inputImageUploadType: "temp",
            inputImageNodeIds: ["8", "9"],
            outputNodeId: "16",
          },
        },
      },
    }),
    inputImages: [1, 2].map((index) => ({
      buffer: Buffer.from(`fixture-${index}`),
      mimeType: "image/png",
    })),
  });

  const submitted = parseJsonBody(3).prompt as Record<string, unknown>;
  expect(Object.keys(submitted).toSorted()).toEqual(["10", "14", "16", "8", "9"].toSorted());
  expect(submitted).not.toHaveProperty("4");
  expect(submitted).not.toHaveProperty("11");
  expect(submitted).not.toHaveProperty("12");
  const inputs10 = (submitted["10"] as { inputs: Record<string, unknown> }).inputs;
  expect(inputs10.prompt).toBe("combine the refs");
  expect((submitted["8"] as { inputs: Record<string, unknown> }).inputs.image).toBe(
    "up1.png [temp]",
  );
  expect((submitted["9"] as { inputs: Record<string, unknown> }).inputs.image).toBe(
    "up2.png [temp]",
  );
});

it("fails loud when a named model has no per-model config entry", async () => {
  await expect(
    comfyProviders.image.generateImage({
      provider: "comfy",
      model: "comfy/example-missing",
      prompt: "unknown model",
      cfg: buildComfyConfig({ image: { generate: testWorkflowConfig() } }),
    }),
  ).rejects.toThrow('no per-model config for "example-missing"');
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("fails loud when a named model has no edit workflow for a reference request", async () => {
  await expect(
    comfyProviders.image.generateImage({
      provider: "comfy",
      model: "comfy/example-t2i-only",
      prompt: "refs on a t2i-only model",
      cfg: buildComfyConfig({
        image: { generate: testWorkflowConfig() },
        models: {
          "example-t2i-only": {
            generate: {
              workflow: {
                "104": { inputs: { text: "" } },
                "9": { inputs: {} },
              },
              promptNodeId: "104",
              outputNodeId: "9",
            },
          },
        },
      }),
      inputImages: [{ buffer: Buffer.from("fixture-1"), mimeType: "image/png" }],
    }),
  ).rejects.toThrow("no reference/edit workflow");
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("fails loud when a named model's entry graph has no reference slots", async () => {
  await expect(
    comfyProviders.image.generateImage({
      provider: "comfy",
      model: "comfy/example-slotless",
      prompt: "refs on a slotless entry graph",
      cfg: buildComfyConfig({
        image: { generate: testWorkflowConfig() },
        models: {
          "example-slotless": {
            workflow: {
              "104": { inputs: { text: "" } },
              "9": { inputs: {} },
            },
            promptNodeId: "104",
            outputNodeId: "9",
          },
        },
      }),
      inputImages: [{ buffer: Buffer.from("fixture-1"), mimeType: "image/png" }],
    }),
  ).rejects.toThrow("inputImageNodeIds must contain at least 1 node ID");
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("selects the named model's t2i graph over the base generate graph", async () => {
  mockLocalImageResponses("named-t2i");
  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "comfy/example-generator",
    prompt: "named text only",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
      },
      models: {
        "example-generator": {
          workflow: {
            "104": { inputs: { text: "" } },
            "107": { inputs: { seed: 1 } },
            "9": { inputs: {} },
          },
          promptNodeId: "104",
          promptInputName: "text",
          seedNodeId: "107",
          seedInputName: "seed",
          outputNodeId: "9",
        },
      },
    }),
  });

  expect(parseJsonBody(1)).toEqual({
    prompt: {
      "104": { inputs: { text: "named text only" } },
      "107": { inputs: { seed: expect.any(Number) } },
      "9": { inputs: {} },
    },
  });
});

it("keeps the default workflow model untouched when a models map exists", async () => {
  mockLocalImageResponses("default-model");
  const result = await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "default path",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
      },
      models: {
        "example-generator": {
          workflow: {
            "104": { inputs: { text: "" } },
            "9": { inputs: {} },
          },
          promptNodeId: "104",
          outputNodeId: "9",
        },
      },
    }),
  });

  expect(parseJsonBody(1)).toEqual({
    prompt: {
      "6": { inputs: { text: "default path" } },
      "9": { inputs: {} },
    },
  });
  expect(result.model).toBe("workflow");
});

it("uploads distinct same-basename references collision-free in input mode", async () => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ name: "photo.png" }))
    .mockResolvedValueOnce(fetchGuardJson({ name: "photo-1.png" }))
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "collision-free" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "collision-free": {
          outputs: { "99": { images: [{ filename: "edited.png", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("edited-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "two same-basename references",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit: {
          workflow: {
            "16": { inputs: { text: "" } },
            "20": { inputs: { image: "" } },
            "21": { inputs: { image: "" } },
            "99": { inputs: {} },
          },
          promptNodeId: "16",
          inputImageNodeIds: ["20", "21"],
          outputNodeId: "99",
        },
      },
    }),
    inputImages: [1, 2].map((index) => ({
      buffer: Buffer.from(`fixture-${index}`),
      mimeType: "image/png",
      fileName: "photo.png",
    })),
  });

  const forms = [fetchRequest(1).init?.body, fetchRequest(2).init?.body];
  expect(forms.every((form) => form instanceof FormData)).toBe(true);
  const requestedNames = forms.map((form) => ((form as FormData).get("image") as File).name);
  expect(requestedNames[0]).not.toBe(requestedNames[1]);
  expect(requestedNames.every((name) => name.startsWith("photo"))).toBe(true);
  const submitted = parseJsonBody(3).prompt as Record<string, { inputs: Record<string, unknown> }>;
  expect(submitted["20"]?.inputs.image).toBe("photo.png");
  expect(submitted["21"]?.inputs.image).toBe("photo-1.png");
});

it("rejects duplicate positional slot IDs before network work", async () => {
  await expect(
    comfyProviders.image.generateImage({
      provider: "comfy",
      model: "workflow",
      prompt: "duplicate slots",
      cfg: buildComfyConfig({
        image: {
          generate: testWorkflowConfig(),
          edit: {
            workflow: {
              "16": { inputs: { text: "" } },
              "20": { inputs: { image: "" } },
              "99": { inputs: {} },
            },
            promptNodeId: "16",
            inputImageNodeIds: ["20", "20"],
            outputNodeId: "99",
          },
        },
      }),
      inputImages: [1, 2].map((index) => ({
        buffer: Buffer.from(`fixture-${index}`),
        mimeType: "image/png",
      })),
    }),
  ).rejects.toThrow("must not contain duplicate node IDs");
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("keeps image model routing out of video requests", async () => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "video-named" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "video-named": {
          outputs: { "21": { videos: [{ filename: "clip.mp4", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("video-data"), "video/mp4"));

  const result = await comfyProviders.video.generateVideo({
    provider: "comfy",
    model: "comfy/example-video",
    prompt: "video prompt",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
      },
      video: {
        workflow: { "12": { inputs: { text: "" } }, "21": { inputs: {} } },
        promptNodeId: "12",
        outputNodeId: "21",
      },
      models: {
        "example-video": {
          workflow: { "104": { inputs: { text: "" } }, "9": { inputs: {} } },
          promptNodeId: "104",
          outputNodeId: "9",
        },
      },
    }),
  });

  expect(parseJsonBody(1)).toEqual({
    prompt: { "12": { inputs: { text: "video prompt" } }, "21": { inputs: {} } },
  });
  expect(result.videos[0]?.buffer).toEqual(Buffer.from("video-data"));
});

it("keeps image model routing out of music requests", async () => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "music-named" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "music-named": {
          outputs: { "18": { audio: [{ filename: "track.flac", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("audio-data"), "audio/flac"));

  const result = await comfyProviders.music.generateMusic({
    provider: "comfy",
    model: "comfy/example-music",
    prompt: "music prompt",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
      },
      music: {
        workflow: { "3": { inputs: { text: "" } }, "18": { inputs: {} } },
        promptNodeId: "3",
        outputNodeId: "18",
      },
      models: {
        "example-music": {
          workflow: { "104": { inputs: { text: "" } }, "9": { inputs: {} } },
          promptNodeId: "104",
          outputNodeId: "9",
        },
      },
    }),
  });

  expect(parseJsonBody(1)).toEqual({
    prompt: { "3": { inputs: { text: "music prompt" } }, "18": { inputs: {} } },
  });
  expect(result.tracks[0]?.buffer).toEqual(Buffer.from("audio-data"));
});

it("runs the documented per-model shape with operation timing overrides", async () => {
  const cfg = buildComfyConfig({
    image: { generate: testWorkflowConfig() },
    models: {
      "example-docs": {
        workflow: {
          "104": { inputs: { text: "" } },
          "30": { inputs: { image: "" } },
          "9": { inputs: {} },
        },
        promptNodeId: "104",
        inputImageNodeIds: ["30"],
        outputNodeId: "9",
        generate: { timeoutMs: 123456 },
        edit: { timeoutMs: 654321 },
      },
    },
  });

  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "doc-shape-gen" }))
    .mockResolvedValueOnce(fetchGuardJson(generatedHistory("doc-shape-gen")))
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("png-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "comfy/example-docs",
    prompt: "doc shape generate",
    cfg,
  });
  expect(fetchRequest(1).timeoutMs).toBeCloseTo(123456, 0);
  expect(parseJsonBody(1)).toEqual({
    prompt: {
      "104": { inputs: { text: "doc shape generate" } },
      "30": { inputs: { image: "" } },
      "9": { inputs: {} },
    },
  });

  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ name: "ref-one.png" }))
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "doc-shape-edit" }))
    .mockResolvedValueOnce(fetchGuardJson(generatedHistory("doc-shape-edit")))
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("png-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "comfy/example-docs",
    prompt: "doc shape edit",
    cfg,
    inputImages: [
      { buffer: Buffer.from("fixture"), mimeType: "image/png", fileName: "ref-one.png" },
    ],
  });
  expect(fetchRequest(4).timeoutMs).toBeCloseTo(654321, 0);
  const submitted = parseJsonBody(5).prompt as Record<string, { inputs: Record<string, unknown> }>;
  expect(submitted["104"]?.inputs.text).toBe("doc shape edit");
  expect(submitted["30"]?.inputs.image).toBe("ref-one.png");
  expect(submitted).not.toHaveProperty("6");
});

it("honors a named model's own graph plus operation overrides without base leakage", async () => {
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ name: "ref.png" }))
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "model-edit" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "model-edit": {
          outputs: { "9": { images: [{ filename: "edited.png", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("edited-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "comfy/example-editor",
    prompt: "per model edit",
    cfg: buildComfyConfig({
      image: {
        generate: testWorkflowConfig(),
        edit: {
          workflow: {
            "4": { inputs: { text: "" } },
            "11": { inputs: { image: "" } },
            "8": { inputs: {} },
          },
          promptNodeId: "4",
          inputImageNodeIds: ["11"],
          outputNodeId: "8",
        },
      },
      models: {
        "example-editor": {
          workflow: {
            "104": { inputs: { text: "" } },
            "30": { inputs: { image: "" } },
            "9": { inputs: {} },
          },
          promptNodeId: "104",
          inputImageNodeIds: ["30"],
          outputNodeId: "9",
          edit: { timeoutMs: 654321 },
        },
      },
    }),
    inputImages: [{ buffer: Buffer.from("fixture"), mimeType: "image/png", fileName: "ref.png" }],
  });

  const submitted = parseJsonBody(2).prompt as Record<string, unknown>;
  expect(submitted).not.toHaveProperty("4");
  expect(submitted).not.toHaveProperty("11");
  expect(submitted).toHaveProperty("104");
  expect(submitted).toHaveProperty("30");
  expect((submitted["30"] as { inputs: Record<string, unknown> }).inputs.image).toBe("ref.png");
});

it("replaces the base image graph when the edit operation selects its own workflow", async () => {
  const cfg = buildComfyConfig({
    image: {
      workflow: {
        "6": { inputs: { text: "" } },
        "7": { inputs: { image: "" } },
        "9": { inputs: {} },
      },
      promptNodeId: "6",
      inputImageNodeId: "7",
      outputNodeId: "9",
      edit: {
        workflow: {
          "16": { inputs: { text: "" } },
          "20": { inputs: { image: "" } },
          "99": { inputs: {} },
        },
        promptNodeId: "16",
        inputImageNodeIds: ["20"],
        outputNodeId: "99",
      },
    },
  });

  fetchWithSsrFGuardMock.mockResolvedValueOnce(fetchGuardJson({ name: "upload.png" }));
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "atomic-edit" }))
    .mockResolvedValueOnce(
      fetchGuardJson({
        "atomic-edit": {
          outputs: { "99": { images: [{ filename: "edited.png", type: "output" }] } },
        },
      }),
    )
    .mockResolvedValueOnce(fetchGuardResponse(Buffer.from("edited-data"), "image/png"));

  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "edit with operation graph",
    cfg,
    inputImages: [
      { buffer: Buffer.from("fixture"), mimeType: "image/png", fileName: "upload.png" },
    ],
  });

  const submitted = parseJsonBody(2).prompt as Record<string, { inputs: Record<string, unknown> }>;
  expect(Object.keys(submitted).toSorted()).toEqual(["16", "20", "99"]);
  expect(submitted["16"]?.inputs.text).toBe("edit with operation graph");
  expect(submitted["20"]?.inputs.image).toBe("upload.png");
  expect(submitted).not.toHaveProperty("6");

  mockLocalImageResponses("atomic-generate");
  await comfyProviders.image.generateImage({
    provider: "comfy",
    model: "workflow",
    prompt: "generate keeps base",
    cfg,
  });
  expect(parseJsonBody(5)).toEqual({
    prompt: {
      "6": { inputs: { text: "generate keeps base" } },
      "7": { inputs: { image: "" } },
      "9": { inputs: {} },
    },
  });
});
