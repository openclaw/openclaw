import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withFetchPreconnect, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsAccessTokenProvider } from "./attachments/types.js";
import { buildTeamsFileInfoCard } from "./graph-chat.js";
import { getDriveItemProperties, uploadAndShareSharePoint } from "./graph-upload.js";
import {
  MSTEAMS_REQUEST_TIMEOUT_MS,
  resolveMSTeamsSharePointUploadTimeoutMs,
} from "./request-timeout.js";
import {
  MSTEAMS_SHAREPOINT_FOLDER_ERROR,
  MSTEAMS_SHAREPOINT_FOLDER_PATTERN,
} from "./sharepoint-folder.js";

const SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS = resolveMSTeamsSharePointUploadTimeoutMs(0);
const DEFAULT_BUFFER = Buffer.from("world");
const DEFAULT_UPLOAD_RESULT = { id: "item-1", webUrl: "https://example.com/1", name: "a.txt" };
const DEFAULT_DRIVE_PROPERTIES = {
  eTag: '"{file-1},1"',
  webDavUrl: "https://example.com/a.txt",
  name: "a.txt",
};
const tokenProvider = { getAccessToken: vi.fn(async () => "graph-token") };

afterEach(() => vi.unstubAllGlobals());

type FetchCall = [string, RequestInit | undefined];

function requireFetchCall(fetchFn: ReturnType<typeof vi.fn>, index = 0): FetchCall {
  const call = fetchFn.mock.calls[index] as unknown as FetchCall | undefined;
  if (!call) {
    throw new Error(`fetch call ${index} missing`);
  }
  return call;
}

function expectGraphUploadFetch(
  fetchFn: ReturnType<typeof vi.fn>,
  expectedUrl: string,
  contentType = "application/octet-stream",
): void {
  const [url, init] = requireFetchCall(fetchFn);
  const headers = new Headers(init?.headers);
  expect(url).toBe(expectedUrl);
  expect(init?.method).toBe("PUT");
  expect(headers.get("Authorization")).toBe("Bearer graph-token");
  expect(headers.get("Content-Type")).toBe(contentType);
  expect(headers.get("User-Agent")).toMatch(/^teams\.ts\[apps\]\/.+ OpenClaw\/.+$/);
}

function bodyOnlyErrorResponse(body: string, status = 500): Response {
  return {
    ok: false,
    status,
    headers: new Headers(),
    body: new Response(body).body,
  } as unknown as Response;
}

type GraphRoute = {
  includes: string;
  respond: (init?: RequestInit) => Response | Promise<Response>;
};

function createGraphFetch(...routes: GraphRoute[]): ReturnType<typeof vi.fn> {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const route = routes.find((candidate) => url.includes(candidate.includes));
    if (!route) {
      throw new Error(`Unexpected SharePoint request: ${url}`);
    }
    return await route.respond(init);
  });
}

function fixedGraphRoute(includes: string, value: unknown, status = 200): GraphRoute {
  return {
    includes,
    respond: () =>
      typeof value === "string"
        ? new Response(value, { status })
        : Response.json(value, { status }),
  };
}

function successfulGraphRoutes(): GraphRoute[] {
  return [
    fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
    fixedGraphRoute("/members", { value: [{ userId: "user-1" }] }),
    fixedGraphRoute("/createLink", { link: { webUrl: "https://example.com/private" } }),
    fixedGraphRoute("/drive/items/item-1?", DEFAULT_DRIVE_PROPERTIES),
  ];
}

function createGraphSendAuthority() {
  let current = true;
  const error = new Error("Teams send authority closed");
  return {
    error,
    revoke: () => {
      current = false;
    },
    handoff: {
      assertDirectAdapterHandoff: () => {
        if (!current) {
          throw error;
        }
      },
      onPlatformSendDispatch: vi.fn(async () => {}),
    },
  };
}

function hangingGraphRoute(includes: string): GraphRoute {
  return {
    includes,
    respond: async (init) =>
      await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("Expected fetch AbortSignal"));
          return;
        }
        signal.addEventListener("abort", () => reject(abortReasonError(signal)), { once: true });
      }),
  };
}

function runGraphUpload(
  fetchFn: ReturnType<typeof vi.fn>,
  overrides: Partial<Parameters<typeof uploadAndShareSharePoint>[0]> = {},
): ReturnType<typeof uploadAndShareSharePoint> {
  vi.stubGlobal("fetch", withFetchPreconnect(fetchFn));
  return uploadAndShareSharePoint({
    buffer: DEFAULT_BUFFER,
    filename: DEFAULT_UPLOAD_RESULT.name,
    siteId: "site-123",
    tokenProvider,
    ...overrides,
  });
}

function uploadWithPerUserSharing(
  fetchFn: ReturnType<typeof vi.fn>,
  accessTokenProvider: MSTeamsAccessTokenProvider = tokenProvider,
) {
  return runGraphUpload(fetchFn, {
    chatId: "chat-123",
    usePerUserSharing: true,
    tokenProvider: accessTokenProvider,
  });
}

async function waitForFetchCall(fetchFn: ReturnType<typeof vi.fn>, index = 0): Promise<void> {
  await vi.waitFor(() => requireFetchCall(fetchFn, index));
}

function fetchSignal(fetchFn: ReturnType<typeof vi.fn>, index = 0): AbortSignal {
  const [, init] = requireFetchCall(fetchFn, index);
  const signal = (init as RequestInit | undefined)?.signal;
  if (!(signal instanceof AbortSignal)) {
    throw new Error("Expected fetch AbortSignal");
  }
  return signal;
}

function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("fetch request aborted");
}

function createHangingFetch(): ReturnType<typeof vi.fn> {
  return createGraphFetch(hangingGraphRoute(""));
}

function createHangingBodyFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    if (!signal) {
      throw new Error("Expected fetch AbortSignal");
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener(
            "abort",
            () => controller.error(signal.reason ?? new Error("aborted")),
            { once: true },
          );
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
}

function createDelayedUploadFetch(value: unknown, delayMs: number): ReturnType<typeof vi.fn> {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    if (!signal) {
      throw new Error("Expected fetch AbortSignal");
    }
    return await new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(abortReasonError(signal)), { once: true });
      setTimeout(() => resolve(Response.json(value)), delayMs);
    });
  });
}

function expectMSTeamsTimeout(promise: Promise<unknown>, label: string, timeoutMs: number) {
  return expect(promise).rejects.toMatchObject({
    name: "TimeoutError",
    message: `${label} timed out after ${timeoutMs}ms`,
  });
}

type UploadToSharePointParams = Partial<
  Omit<Parameters<typeof uploadAndShareSharePoint>[0], "chatId" | "usePerUserSharing">
> & { fetchFn?: typeof fetch };

async function uploadToSharePoint(params: UploadToSharePointParams = {}) {
  const uploadFetch = params.fetchFn ?? fetch;
  const fetchFn = withFetchPreconnect(
    vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/createLink")) {
        return Response.json({ link: { webUrl: "https://example.com/share" } });
      }
      return await uploadFetch(input, init);
    }),
  );
  vi.stubGlobal("fetch", fetchFn);
  const result = await uploadAndShareSharePoint({
    buffer: params.buffer ?? DEFAULT_BUFFER,
    filename: params.filename ?? DEFAULT_UPLOAD_RESULT.name,
    siteId: params.siteId ?? "site-123",
    tokenProvider: params.tokenProvider ?? tokenProvider,
    contentType: params.contentType,
    assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
    onPlatformSendDispatch: params.onPlatformSendDispatch,
  });
  return { id: result.itemId };
}

async function startTimedUpload(
  fetchFn: ReturnType<typeof vi.fn>,
  filename: string,
  buffer = DEFAULT_BUFFER,
) {
  const timeoutMs = resolveMSTeamsSharePointUploadTimeoutMs(buffer.length);
  const upload = uploadToSharePoint({
    buffer,
    filename,
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  await waitForFetchCall(fetchFn);
  return { upload, signal: fetchSignal(fetchFn), timeoutMs };
}

const SHAREPOINT_INVALID_FOLDERS = [
  "../secrets",
  "a/b",
  "a\\b",
  ".",
  "..",
  "Team:Reports",
  " Team:Reports ",
  'Team"Reports',
  "Team*Reports",
  "Team<Reports",
  "Team>Reports",
  "Team?Reports",
  "Reports#2026",
  "Reports%2026",
  " Reports#2026 ",
  "Team|Reports",
  "Reports.",
  "Reports. ",
  "~$Reports",
  "~Reports",
  "Team_vti_Reports",
  "Team_VTI_Reports",
  ".lock",
  "CON",
  "con",
  "PRN",
  "Aux",
  "nul",
  "COM0",
  "com9",
  "LPT0",
  "Lpt9",
  "desktop.ini",
  "Desktop.INI",
  "forms",
  "Forms",
  "\u309BReports",
  "\u1027Reports",
  "  con",
  "\tCON\t",
  " ~Reports",
  "a\nb.",
  " a_VTI_b ",
  "\uD800",
  "Reports\uD83D",
  "\uDC01Reports",
  "Team\uDBFF\uDBFFReports",
  "a".repeat(256),
  ` ${"a".repeat(256)} `,
  "\u{1F4C1}".repeat(256),
];

const SHAREPOINT_VALID_FOLDERS = [
  ["Team Reports", "Team%20Reports"],
  ["Équipe Données", "%C3%89quipe%20Donn%C3%A9es"],
  ["COM10", "COM10"],
  ["Console", "Console"],
  ["Contacts", "Contacts"],
  ["lock", "lock"],
  ["desktop.ini.bak", "desktop.ini.bak"],
  ["Forms Archive", "Forms%20Archive"],
  ["vti_Reports", "vti_Reports"],
  ["Reports \u{1F4C1}", "Reports%20%F0%9F%93%81"],
  [` ${"a".repeat(255)} `, "a".repeat(255)],
  ["\u{1F4C1}".repeat(128), "%F0%9F%93%81".repeat(128)],
  ["\u{1F4C1}".repeat(255), "%F0%9F%93%81".repeat(255)],
] as const;

describe("graph upload helpers", () => {
  it.each(["application/pdf"])(
    "uploads to SharePoint with the site drive path and MIME %s",
    async (contentType) => {
      const backing = Buffer.from([0xfe, 0xfd, 1, 2, 3, 0xfc]);
      const buffer = backing.subarray(2, 5);
      const expectedBytes = Buffer.from([0, 0x80, 0xff]);
      const { promise: tokenReady, resolve: finishToken } = createDeferred<string>();
      const delayedTokenProvider = { getAccessToken: vi.fn(async () => await tokenReady) };
      const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
        backing.fill(0);
        expect(Buffer.from(await new Response(init?.body).arrayBuffer())).toEqual(expectedBytes);
        return Response.json({ id: "item-2", webUrl: "https://example.com/2", name: "b.txt" });
      });

      const upload = uploadToSharePoint({
        buffer,
        contentType,
        filename: "b.txt",
        tokenProvider: delayedTokenProvider,
        fetchFn: withFetchPreconnect(fetchFn),
      });
      await vi.waitFor(() => expect(delayedTokenProvider.getAccessToken).toHaveBeenCalledOnce());
      expect(fetchFn).not.toHaveBeenCalled();
      expectedBytes.copy(buffer);
      finishToken("graph-token");
      const result = await upload;

      expectGraphUploadFetch(
        fetchFn,
        "https://graph.microsoft.com/v1.0/sites/site-123/drive/root:/OpenClawShared/b.txt:/content?@microsoft.graph.conflictBehavior=rename",
        contentType,
      );
      expect(result).toEqual({
        id: "item-2",
      });
    },
  );

  it("uploads to a custom folder when folderName is specified", async () => {
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", { id: "item-custom" }),
      fixedGraphRoute("/createLink", { link: { webUrl: "https://example.com/share" } }),
    );

    const result = await runGraphUpload(fetchFn, { folderName: " BotUploads " });

    const [url] = requireFetchCall(fetchFn);
    expect(url).toBe(
      "https://graph.microsoft.com/v1.0/sites/site-123/drive/root:/BotUploads/a.txt:/content?@microsoft.graph.conflictBehavior=rename",
    );
    expect(result.itemId).toBe("item-custom");
  });

  it("falls back to the default folder when folderName is blank", async () => {
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
      fixedGraphRoute("/createLink", { link: { webUrl: "https://example.com/share" } }),
    );

    await runGraphUpload(fetchFn, { folderName: "   " });

    const [url] = requireFetchCall(fetchFn);
    expect(url).toContain("/drive/root:/OpenClawShared/a.txt:/content");
  });

  it("encodes reserved folder characters in the upload path", async () => {
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", { id: "item-hash" }),
      fixedGraphRoute("/createLink", { link: { webUrl: "https://example.com/share" } }),
    );

    await runGraphUpload(fetchFn, { folderName: "Q&A [2026]" });

    const [url] = requireFetchCall(fetchFn);
    expect(url).toContain("/drive/root:/Q%26A%20%5B2026%5D/a.txt:/content");
  });

  it.each(SHAREPOINT_INVALID_FOLDERS)(
    "rejects SharePoint-invalid folder name %j before any Graph request",
    async (folderName) => {
      const fetchFn = createGraphFetch();
      await expect(runGraphUpload(fetchFn, { folderName })).rejects.toThrow(
        MSTEAMS_SHAREPOINT_FOLDER_ERROR,
      );
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  it.each(SHAREPOINT_VALID_FOLDERS)(
    "accepts SharePoint-valid folder name %j",
    async (folderName, encoded) => {
      const fetchFn = createGraphFetch(
        fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
        fixedGraphRoute("/createLink", { link: { webUrl: "https://example.com/share" } }),
      );

      await runGraphUpload(fetchFn, { folderName });

      const [url] = requireFetchCall(fetchFn);
      expect(url).toContain(`/drive/root:/${encoded}/a.txt:/content`);
    },
  );

  it.each([
    ...SHAREPOINT_INVALID_FOLDERS.map((folder) => [folder, false] as const),
    ...SHAREPOINT_VALID_FOLDERS.map(([folder]) => [folder, true] as const),
    ...["", "   ", " BotUploads ", "Q&A [2026]"].map((folder) => [folder, true] as const),
  ])("matches the config schema pattern verdict for %j", (folder, valid) => {
    expect(MSTEAMS_SHAREPOINT_FOLDER_PATTERN.flags).toBe("");
    expect(MSTEAMS_SHAREPOINT_FOLDER_PATTERN.test(folder)).toBe(valid);
    expect(new RegExp(MSTEAMS_SHAREPOINT_FOLDER_PATTERN.source, "u").test(folder)).toBe(valid);
  });

  it("uploads with conflictBehavior=rename and resolves the assigned file name by id", async () => {
    const fetchFn = vi.fn(async (url: string) =>
      Response.json(
        url.includes("/drive/items/item-9?")
          ? { ...DEFAULT_DRIVE_PROPERTIES, name: "image-1 1.png" }
          : { id: "item-9" },
      ),
    );

    const uploaded = await uploadToSharePoint({
      buffer: Buffer.from("img"),
      filename: "image-1.png",
      fetchFn: withFetchPreconnect(fetchFn),
    });

    expectGraphUploadFetch(
      fetchFn,
      "https://graph.microsoft.com/v1.0/sites/site-123/drive/root:/OpenClawShared/image-1.png:/content?@microsoft.graph.conflictBehavior=rename",
    );
    const result = await getDriveItemProperties({
      siteId: "site-123",
      itemId: uploaded.id,
      tokenProvider,
    });
    expect(result.name).toBe("image-1 1.png");
  });

  it("rejects upload responses missing the item id", async () => {
    const fetchFn = vi.fn(async () => Response.json({}));

    await expect(
      uploadToSharePoint({
        filename: "bad.txt",
        fetchFn: withFetchPreconnect(fetchFn),
      }),
    ).rejects.toThrow("SharePoint upload response missing required fields");
  });

  it("bounds upload error bodies without requiring response.text()", async () => {
    const fetchFn = vi.fn(async () =>
      bodyOnlyErrorResponse(`${"upload-denied ".repeat(4096)}tail-marker`, 413),
    );

    let error: unknown;
    try {
      await uploadToSharePoint({
        filename: "large.txt",
        fetchFn: fetchFn as unknown as typeof fetch,
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("SharePoint upload failed (413): upload-denied");
    expect(message).not.toContain("tail-marker");
    expect(message.length).toBeLessThan(700);
  });
});

describe("graph upload request timeouts", () => {
  afterEach(() => vi.useRealTimers());

  it("bounds Graph token acquisition before starting an upload", async () => {
    vi.useFakeTimers();
    const hangingTokenProvider = {
      getAccessToken: vi.fn(async () => await new Promise<string>(() => {})),
    };
    const fetchFn = vi.fn();

    const upload = uploadToSharePoint({
      filename: "token-hang.txt",
      tokenProvider: hangingTokenProvider,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const assertion = expect(upload).rejects.toThrow(
      `MS Teams Graph token acquisition timed out after ${MSTEAMS_REQUEST_TIMEOUT_MS}ms`,
    );

    await vi.advanceTimersByTimeAsync(MSTEAMS_REQUEST_TIMEOUT_MS);

    await assertion;
    expect(hangingTokenProvider.getAccessToken).toHaveBeenCalledOnce();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("keeps the SharePoint timeout active while reading the response body", async () => {
    vi.useFakeTimers();
    const fetchFn = createHangingBodyFetch();
    const { upload, signal, timeoutMs } = await startTimedUpload(fetchFn, "body-hang.txt");
    const assertion = expectMSTeamsTimeout(upload, "MS Teams SharePoint upload", timeoutMs);

    await Promise.all([assertion, vi.advanceTimersByTimeAsync(timeoutMs)]);
    expect(signal.aborted).toBe(true);
  });

  it("sizes the SharePoint upload timeout for slow large transfers", async () => {
    vi.useFakeTimers();
    const timersBeforeUpload = vi.getTimerCount();
    const buffer = Buffer.alloc(1024 * 1024);
    const timeoutMs = resolveMSTeamsSharePointUploadTimeoutMs(buffer.length);
    const uploadResponse = {
      id: "item-large",
      webUrl: "https://example.com/large",
      name: "large.bin",
    };
    const fetchFn = createDelayedUploadFetch(
      uploadResponse,
      SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS + 1_000,
    );
    const { upload, signal } = await startTimedUpload(fetchFn, "large.bin", buffer);

    await vi.advanceTimersByTimeAsync(SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(upload).resolves.toEqual({ id: uploadResponse.id });
    expect(vi.getTimerCount()).toBe(timersBeforeUpload);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect(vi.getTimerCount()).toBe(timersBeforeUpload);
    expect(abortReasonError(signal).name).not.toBe("TimeoutError");
    expect(timeoutMs).toBeGreaterThan(SHAREPOINT_UPLOAD_BASE_TIMEOUT_MS + 1_000);
  });

  it("aborts slow large SharePoint uploads after the size-aware transfer budget", async () => {
    vi.useFakeTimers();
    const buffer = Buffer.alloc(1024 * 1024);
    const fetchFn = createHangingFetch();
    const { upload, signal, timeoutMs } = await startTimedUpload(fetchFn, "large-hang.bin", buffer);
    const assertion = expectMSTeamsTimeout(upload, "MS Teams SharePoint upload", timeoutMs);

    await vi.advanceTimersByTimeAsync(timeoutMs);

    await assertion;
    expect(signal.aborted).toBe(true);
  });

  it("fails closed when per-user member lookup times out", async () => {
    vi.useFakeTimers();
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
      hangingGraphRoute("/members"),
    );

    const upload = uploadWithPerUserSharing(fetchFn);
    await vi.advanceTimersByTimeAsync(0);
    await waitForFetchCall(fetchFn, 1);
    const memberSignal = fetchSignal(fetchFn, 1);
    const assertion = expectMSTeamsTimeout(
      upload,
      "MS Teams SharePoint request",
      MSTEAMS_REQUEST_TIMEOUT_MS,
    );

    await vi.advanceTimersByTimeAsync(MSTEAMS_REQUEST_TIMEOUT_MS);

    await assertion;
    expect(memberSignal.aborted).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("fails closed when per-user member lookup has a transient Graph error", async () => {
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
      fixedGraphRoute("/members", "temporarily unavailable", 503),
    );

    await expect(uploadWithPerUserSharing(fetchFn)).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("creates a per-user link when member lookup succeeds", async () => {
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
      fixedGraphRoute("/members", { value: [{ userId: "user-1" }, { userId: "user-2" }] }),
      fixedGraphRoute("/createLink", { link: { webUrl: "https://example.com/private" } }),
    );

    await expect(uploadWithPerUserSharing(fetchFn)).resolves.toMatchObject({
      itemId: DEFAULT_UPLOAD_RESULT.id,
    });
    const [createLinkUrl, createLinkInit] = requireFetchCall(fetchFn, 2);
    expect(createLinkUrl).toContain("/beta/");
    expect((createLinkInit as RequestInit | undefined)?.body).toBe(
      JSON.stringify({
        type: "view",
        scope: "users",
        recipients: [{ objectId: "user-1" }, { objectId: "user-2" }],
      }),
    );
  });

  it("sends every upload request to the Graph host of the token provider's cloud", async () => {
    const fetchFn = createGraphFetch(...successfulGraphRoutes());

    await uploadWithPerUserSharing(fetchFn, {
      ...tokenProvider,
      graphOrigin: "https://graph.microsoft.us",
    });

    expect(fetchFn.mock.calls.map(([url]) => new URL(url as string).origin)).toEqual([
      "https://graph.microsoft.us",
      "https://graph.microsoft.us",
      "https://graph.microsoft.us",
    ]);
  });

  it("fails closed when Graph denies member lookup", async () => {
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
      fixedGraphRoute("/members", "forbidden", 403),
    );

    await expect(uploadWithPerUserSharing(fetchFn)).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining("verify Graph chat-member permissions"),
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the member lookup token provider rejects with 403", async () => {
    const tokenError = Object.assign(new Error("token unavailable"), { statusCode: 403 });
    const tokenProvider403 = {
      getAccessToken: vi
        .fn()
        .mockResolvedValueOnce("graph-token")
        .mockRejectedValueOnce(tokenError)
        .mockResolvedValueOnce("graph-token"),
    };
    const fetchFn = createGraphFetch(fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT));

    await expect(uploadWithPerUserSharing(fetchFn, tokenProvider403)).rejects.toBe(tokenError);
    expect(tokenProvider403.getAccessToken).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("fails closed when member lookup returns no recipients", async () => {
    const fetchFn = createGraphFetch(
      fixedGraphRoute("/content", DEFAULT_UPLOAD_RESULT),
      fixedGraphRoute("/members", { value: [] }),
    );

    await expect(uploadWithPerUserSharing(fetchFn)).rejects.toThrow(
      "MS Teams chat member lookup returned no recipients",
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("graph upload send authority", () => {
  function runPreparation(
    step: string,
    fetchFn: ReturnType<typeof vi.fn>,
    overrides: Partial<Parameters<typeof uploadAndShareSharePoint>[0]>,
  ) {
    vi.stubGlobal("fetch", withFetchPreconnect(fetchFn));
    return step === "properties"
      ? getDriveItemProperties({
          siteId: "site-123",
          itemId: "item-1",
          tokenProvider,
          ...overrides,
        })
      : runGraphUpload(fetchFn, {
          chatId: "chat-123",
          usePerUserSharing: true,
          ...overrides,
        });
  }

  it.each([
    { step: "upload", tokenCall: 1 },
    { step: "members", tokenCall: 2 },
    { step: "sharing", tokenCall: 3 },
    { step: "properties", tokenCall: 1 },
  ])("stops $step after authority closes during token acquisition", async ({ step, tokenCall }) => {
    const authority = createGraphSendAuthority();
    const tokenStarted = createDeferred<void>();
    const tokenReady = createDeferred<string>();
    let calls = 0;
    const delayedTokenProvider = {
      getAccessToken: vi.fn(async () => {
        if (++calls === tokenCall) {
          tokenStarted.resolve();
          return await tokenReady.promise;
        }
        return "graph-token";
      }),
    };
    const fetchFn = createGraphFetch(...successfulGraphRoutes());
    const operation = runPreparation(step, fetchFn, {
      tokenProvider: delayedTokenProvider,
      ...authority.handoff,
    });
    const assertion = expect(operation).rejects.toMatchObject({ cause: authority.error });

    await tokenStarted.promise;
    expect(fetchFn).toHaveBeenCalledTimes(tokenCall - 1);
    authority.revoke();
    tokenReady.resolve("graph-token");

    await assertion;
    expect(fetchFn).toHaveBeenCalledTimes(tokenCall - 1);
    expect(delayedTokenProvider.getAccessToken).toHaveBeenCalledTimes(tokenCall);
    expect(authority.handoff.onPlatformSendDispatch).not.toHaveBeenCalled();
  });

  it.each([
    { completed: "/content", requestCount: 1 },
    { completed: "/members", requestCount: 2 },
  ])(
    "stops the next preparation step after $completed settles under revoked authority",
    async ({ completed, requestCount }) => {
      const authority = createGraphSendAuthority();
      const accessTokenProvider = { getAccessToken: vi.fn(async () => "graph-token") };
      const fetchFn = createGraphFetch(
        ...successfulGraphRoutes().map((route) => ({
          includes: route.includes,
          respond: async (init?: RequestInit) => {
            const response = await route.respond(init);
            if (route.includes === completed) {
              authority.revoke();
            }
            return response;
          },
        })),
      );

      await expect(
        runPreparation("upload", fetchFn, {
          tokenProvider: accessTokenProvider,
          ...authority.handoff,
        }),
      ).rejects.toMatchObject({ cause: authority.error });
      expect(fetchFn).toHaveBeenCalledTimes(requestCount);
      expect(accessTokenProvider.getAccessToken).toHaveBeenCalledTimes(requestCount);
      expect(authority.handoff.onPlatformSendDispatch).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      step: "sharing",
      finalRoute: "/createLink",
      expected: { itemId: DEFAULT_UPLOAD_RESULT.id },
    },
    { step: "properties", finalRoute: "/drive/items/item-1?", expected: DEFAULT_DRIVE_PROPERTIES },
  ])(
    "retains the accepted $step response when authority closes before settlement",
    async ({ step, finalRoute, expected }) => {
      const authority = createGraphSendAuthority();
      const fetchFn = createGraphFetch(
        ...successfulGraphRoutes().map((route) => ({
          includes: route.includes,
          respond: async (init?: RequestInit) => {
            const response = await route.respond(init);
            if (route.includes === finalRoute) {
              authority.revoke();
            }
            return response;
          },
        })),
      );

      await expect(runPreparation(step, fetchFn, authority.handoff)).resolves.toMatchObject(
        expected,
      );
      expect(authority.handoff.onPlatformSendDispatch).not.toHaveBeenCalled();
    },
  );

  it.each([
    { status: 307, redirectedStep: "upload" },
    { status: 307, redirectedStep: "createLink" },
  ])(
    "follows $status $redirectedStep redirects only while authority remains current",
    async ({ status, redirectedStep }) => {
      const requests: Array<{
        path: string;
        method: string;
        body: string;
        authorization?: string;
      }> = [];
      let authority = createGraphSendAuthority();
      let revokeOnRedirect = false;
      const uploadPath = "/v1.0/sites/site-123/drive/root:/OpenClawShared/a.txt:/content";
      const linkPath = "/v1.0/sites/site-123/drive/items/item-1/createLink";
      const redirectPath = `/redirected/${redirectedStep}`;

      await withServer(
        (req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const path = new URL(req.url ?? "/", "http://localhost").pathname;
            requests.push({
              path,
              method: req.method ?? "GET",
              body: Buffer.concat(chunks).toString(),
              authorization: req.headers.authorization,
            });
            if (path === (redirectedStep === "upload" ? uploadPath : linkPath)) {
              if (revokeOnRedirect) {
                authority.revoke();
              }
              res.writeHead(status, { location: redirectPath });
              res.end();
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify(
                path === uploadPath || (path === redirectPath && redirectedStep === "upload")
                  ? DEFAULT_UPLOAD_RESULT
                  : { link: { webUrl: "https://example.com/private" } },
              ),
            );
          });
        },
        async (baseUrl) => {
          const realFetch = globalThis.fetch.bind(globalThis);
          const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            return await realFetch(new URL(`${url.pathname}${url.search}`, baseUrl), init);
          });

          await expect(runGraphUpload(fetchFn, authority.handoff)).resolves.toMatchObject({
            itemId: DEFAULT_UPLOAD_RESULT.id,
          });
          const firstUpload = {
            path: uploadPath,
            method: "PUT",
            body: DEFAULT_BUFFER.toString(),
            authorization: "Bearer graph-token",
          };
          const firstLink = {
            path: linkPath,
            method: "POST",
            body: JSON.stringify({ type: "view", scope: "organization" }),
            authorization: "Bearer graph-token",
          };
          expect(requests).toEqual(
            redirectedStep === "upload"
              ? [firstUpload, { ...firstUpload, path: redirectPath }, firstLink]
              : [firstUpload, firstLink, { ...firstLink, path: redirectPath }],
          );
          expect(authority.handoff.onPlatformSendDispatch).not.toHaveBeenCalled();

          requests.length = 0;
          authority = createGraphSendAuthority();
          revokeOnRedirect = true;
          const outcome = await runGraphUpload(fetchFn, authority.handoff).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
          expect(requests).toEqual(
            redirectedStep === "upload" ? [firstUpload] : [firstUpload, firstLink],
          );
          expect(outcome).toMatchObject({ error: { cause: authority.error } });
          expect(authority.handoff.onPlatformSendDispatch).not.toHaveBeenCalled();
        },
      );
    },
  );
});

describe("graph upload response limits", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects an oversized upload response from a real loopback server", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        const chunk = Buffer.alloc(64 * 1024, 0x20);
        let remaining = 257;
        res.write(
          '{"id":"item-big","webUrl":"https://example.com/big","name":"big.txt","padding":"',
        );
        const writeNext = () => {
          if (remaining <= 0) {
            res.end('"}');
            return;
          }
          remaining -= 1;
          if (res.write(chunk)) {
            setImmediate(writeNext);
          } else {
            res.once("drain", writeNext);
          }
        };
        writeNext();
      },
      async (baseUrl) => {
        const realFetch = globalThis.fetch.bind(globalThis);
        vi.stubGlobal(
          "fetch",
          withFetchPreconnect(
            vi.fn<typeof fetch>(async (input, init) => {
              const url = new URL(input instanceof Request ? input.url : String(input));
              const loopback = new URL(`${url.pathname}${url.search}`, baseUrl);
              return realFetch(loopback, init);
            }),
          ),
        );

        await expect(
          uploadToSharePoint({
            buffer: Buffer.from("x"),
            filename: "big.txt",
          }),
        ).rejects.toThrow(
          "msteams.graph-upload.uploadSharePointFile: JSON response exceeds 16777216 bytes",
        );
      },
    );
  });
});

describe("buildTeamsFileInfoCard", () => {
  it("extracts a unique id from quoted etags and lowercases file extensions", () => {
    expect(
      buildTeamsFileInfoCard({
        eTag: '"{ABC-123},42"',
        name: "Quarterly.Report.PDF",
        webDavUrl: "https://sharepoint.example.com/file.pdf",
      }),
    ).toEqual({
      contentType: "application/vnd.microsoft.teams.card.file.info",
      contentUrl: "https://sharepoint.example.com/file.pdf",
      name: "Quarterly.Report.PDF",
      content: {
        uniqueId: "ABC-123",
        fileType: "pdf",
      },
    });
  });

  it("keeps the raw etag when no version suffix exists and handles extensionless files", () => {
    expect(
      buildTeamsFileInfoCard({
        eTag: "plain-etag",
        name: "README",
        webDavUrl: "https://sharepoint.example.com/readme",
      }),
    ).toEqual({
      contentType: "application/vnd.microsoft.teams.card.file.info",
      contentUrl: "https://sharepoint.example.com/readme",
      name: "README",
      content: {
        uniqueId: "plain-etag",
        fileType: "",
      },
    });
  });
});
