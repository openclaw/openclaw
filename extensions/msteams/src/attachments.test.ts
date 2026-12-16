// Msteams tests cover attachments plugin behavior.
import {
  useAttachmentTestTransport,
  type AttachmentTestTransport,
} from "./attachments/transport.test-support.js";
const installAttachmentTestTransport = useAttachmentTestTransport();
import { cloudFromName } from "@microsoft/teams.api";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveRequestUrl } from "openclaw/plugin-sdk/request-url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsCloudName, PluginRuntime } from "../runtime-api.js";
import { downloadMSTeamsAttachments as downloadAttachments } from "./attachments/download.js";
import { setMSTeamsRuntime } from "./runtime.js";
import { createMSTeamsTokenProvider } from "./sdk.js";

const saveResponseMediaMock = vi.hoisted(() =>
  vi.fn(async (response: Response) => {
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "image/png";
    return {
      id: contentType === "application/pdf" ? "saved.pdf" : "saved.png",
      path: contentType === "application/pdf" ? "/tmp/saved.pdf" : "/tmp/saved.png",
      size: 42,
      contentType,
    };
  }),
);

vi.mock("openclaw/plugin-sdk/media-runtime", async () => ({
  saveResponseMedia: saveResponseMediaMock,
}));

const GRAPH_HOST = "graph.microsoft.com";
const AZUREEDGE_HOST = "azureedge.net";
const TEST_HOST = "x";
const createUrlForHost = (host: string, pathSegment: string) => `https://${host}/${pathSegment}`;
const createTestUrl = (pathSegment: string) => createUrlForHost(TEST_HOST, pathSegment);
const SAVED_PNG_PATH = "/tmp/saved.png";
const SAVED_PDF_PATH = "/tmp/saved.pdf";
const TEST_URL_IMAGE = createTestUrl("img");
const TEST_URL_DOC_PDF = createTestUrl("doc.pdf");
const TEST_URL_FILE_DOWNLOAD = createTestUrl("dl");
const TEST_URL_OUTSIDE_ALLOWLIST = "https://evil.test/img";
const CONTENT_TYPE_IMAGE_PNG = "image/png";
const CONTENT_TYPE_APPLICATION_PDF = "application/pdf";
const CONTENT_TYPE_APPLICATION_ZIP = "application/zip";
const CONTENT_TYPE_TEXT_HTML = "text/html";
const CONTENT_TYPE_TEAMS_FILE_DOWNLOAD_INFO = "application/vnd.microsoft.teams.file.download.info";
const detectMimeDefault = async () => CONTENT_TYPE_IMAGE_PNG;
const saveMediaBufferDefault = async (
  _buffer: Buffer,
  contentType?: string,
  _subdir?: string,
  _maxBytes?: number,
  _originalFilename?: string,
) => ({
  id: "saved.png",
  path: contentType === CONTENT_TYPE_APPLICATION_PDF ? SAVED_PDF_PATH : SAVED_PNG_PATH,
  size: Buffer.byteLength(PNG_BUFFER),
  contentType: contentType ?? CONTENT_TYPE_IMAGE_PNG,
});
const detectMimeMock = vi.fn(detectMimeDefault);
const saveMediaBufferMock = vi.fn(saveMediaBufferDefault);
const runtimeStub = {
  media: {
    detectMime: detectMimeMock,
  },
  channel: {
    media: {
      saveMediaBuffer: saveMediaBufferMock,
    },
  },
} as unknown as PluginRuntime;

type DownloadAttachmentsParams = Parameters<typeof downloadAttachments>[0] &
  AttachmentTestTransport;
type DownloadedMedia = Awaited<ReturnType<typeof downloadAttachments>>;

function downloadMSTeamsAttachments({ fetchFn, resolveFn, ...params }: DownloadAttachmentsParams) {
  installAttachmentTestTransport({ fetchFn, resolveFn });
  return downloadAttachments(params);
}
type DownloadAttachmentsBuildOverrides = Partial<
  Omit<DownloadAttachmentsParams, "attachments" | "allowHosts">
> &
  Pick<DownloadAttachmentsParams, "allowHosts">;
type DownloadAttachmentsNoFetchOverrides = Partial<
  Omit<DownloadAttachmentsParams, "attachments" | "maxBytes" | "allowHosts" | "fetchFn">
> &
  Pick<DownloadAttachmentsParams, "allowHosts">;
type FetchFn = typeof fetch;
type MSTeamsAttachments = DownloadAttachmentsParams["attachments"];
type FetchCallExpectation = { expectFetchCalled?: boolean };
type DownloadedMediaExpectation = { path?: string; kind?: "image" | "document" };

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_ALLOW_HOSTS = [TEST_HOST];
const PNG_BUFFER = Buffer.from("png");
const PDF_BUFFER = Buffer.from("pdf");
const createTokenProvider = (
  tokenOrResolver: string | ((scope: string) => string | Promise<string>) = "token",
) => ({
  getAccessToken: vi.fn(async (scope: string) =>
    typeof tokenOrResolver === "function" ? await tokenOrResolver(scope) : tokenOrResolver,
  ),
});
const asSingleItemArray = <T>(value: T) => [value];
const buildAttachment = <T extends Record<string, unknown>>(contentType: string, props: T) => ({
  contentType,
  ...props,
});
const createHtmlAttachment = (content: string) =>
  buildAttachment(CONTENT_TYPE_TEXT_HTML, { content });
const buildHtmlImageTag = (src: string) => `<img src="${src}" />`;
const createHtmlImageAttachments = (sources: string[], prefix = "") =>
  asSingleItemArray(createHtmlAttachment(`${prefix}${sources.map(buildHtmlImageTag).join("")}`));
const createContentUrlAttachments = (contentType: string, ...contentUrls: string[]) =>
  contentUrls.map((contentUrl) => buildAttachment(contentType, { contentUrl }));
const createImageAttachments = (...contentUrls: string[]) =>
  createContentUrlAttachments(CONTENT_TYPE_IMAGE_PNG, ...contentUrls);
const createPdfAttachments = (...contentUrls: string[]) =>
  createContentUrlAttachments(CONTENT_TYPE_APPLICATION_PDF, ...contentUrls);
const createTeamsFileDownloadInfoAttachments = (
  downloadUrl = TEST_URL_FILE_DOWNLOAD,
  fileType = "png",
) =>
  asSingleItemArray(
    buildAttachment(CONTENT_TYPE_TEAMS_FILE_DOWNLOAD_INFO, {
      content: { downloadUrl, fileType },
    }),
  );
type BinaryPayload = Uint8Array | string;
const createBufferResponse = (payload: BinaryPayload, contentType: string, status = 200) => {
  const raw = typeof payload === "string" ? Buffer.from(payload) : payload;
  return new Response(new Uint8Array(raw), {
    status,
    headers: { "content-type": contentType },
  });
};
const createTextResponse = (body: string, status = 200) => new Response(body, { status });
const createNotFoundResponse = () => new Response("not found", { status: 404 });
const createRedirectResponse = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });
const publicResolve = async () => ({ address: "13.107.136.10" });

const createOkFetchMock = (contentType: string, payload = "png") =>
  vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    createBufferResponse(payload, contentType),
  );
const asFetchFn = (fetchFn: unknown): FetchFn => fetchFn as FetchFn;

const buildDownloadParams = (
  attachments: MSTeamsAttachments,
  overrides: DownloadAttachmentsBuildOverrides = {},
): DownloadAttachmentsParams => {
  return {
    attachments,
    maxBytes: DEFAULT_MAX_BYTES,
    allowHosts: DEFAULT_ALLOW_HOSTS,
    resolveFn: publicResolve,
    ...overrides,
  };
};

const downloadAttachmentsWithFetch = async (
  attachments: MSTeamsAttachments,
  fetchFn: unknown,
  overrides: DownloadAttachmentsNoFetchOverrides = {},
  options: FetchCallExpectation = {},
) => {
  const media = await downloadMSTeamsAttachments(
    buildDownloadParams(attachments, {
      ...overrides,
      fetchFn: asFetchFn(fetchFn),
    }),
  );
  expectMockCallState(fetchFn, options.expectFetchCalled ?? true);
  return media;
};

const createAuthAwareImageFetchMock = (params: { unauthStatus: number; unauthBody: string }) =>
  vi.fn(async (_url: string, opts?: RequestInit) => {
    const headers = new Headers(opts?.headers);
    const hasAuth = Boolean(headers.get("Authorization"));
    if (!hasAuth) {
      return createTextResponse(params.unauthBody, params.unauthStatus);
    }
    return createBufferResponse(PNG_BUFFER, CONTENT_TYPE_IMAGE_PNG);
  });
const expectMockCallState = (mockFn: unknown, shouldCall: boolean) => {
  if (shouldCall) {
    expect(mockFn).toHaveBeenCalled();
  } else {
    expect(mockFn).not.toHaveBeenCalled();
  }
};

const expectAttachmentMediaLength = (media: DownloadedMedia, expectedLength: number) => {
  expect(media).toHaveLength(expectedLength);
};
const expectSingleMedia = (media: DownloadedMedia, expected: DownloadedMediaExpectation = {}) => {
  expectAttachmentMediaLength(media, 1);
  expectFirstMedia(media, expected);
};
const expectFirstMedia = (media: DownloadedMedia, expected: DownloadedMediaExpectation) => {
  const first = media[0];
  if (expected.path !== undefined) {
    expect(first?.path).toBe(expected.path);
  }
  if (expected.kind !== undefined) {
    expect(first?.kind).toBe(expected.kind);
  }
};
describe("msteams attachments", () => {
  beforeEach(() => {
    detectMimeMock.mockReset();
    detectMimeMock.mockImplementation(detectMimeDefault);
    saveMediaBufferMock.mockReset();
    saveMediaBufferMock.mockImplementation(saveMediaBufferDefault);
    saveResponseMediaMock.mockClear();
    setMSTeamsRuntime(runtimeStub);
  });

  describe("downloadMSTeamsAttachments", () => {
    it("supports Teams file.download.info downloadUrl attachments", async () => {
      const media = await downloadAttachmentsWithFetch(
        createTeamsFileDownloadInfoAttachments(),
        createOkFetchMock(CONTENT_TYPE_IMAGE_PNG),
      );
      expectSingleMedia(media);
    });

    it("preserves inline bytes and exact size limits with whitespace", async () => {
      const payload = "Z E = =";
      const data = Buffer.from("64", "hex");
      const attachments = createHtmlImageAttachments([`data:image/png;base64,${payload}`]);

      await expect(
        downloadMSTeamsAttachments(buildDownloadParams(attachments, { maxBytes: data.length - 1 })),
      ).resolves.toEqual([{ kind: "image" }]);
      expect(detectMimeMock).not.toHaveBeenCalled();
      expect(saveMediaBufferMock).not.toHaveBeenCalled();

      await expect(
        downloadMSTeamsAttachments(buildDownloadParams(attachments, { maxBytes: data.length })),
      ).resolves.toEqual([
        { path: SAVED_PNG_PATH, contentType: CONTENT_TYPE_IMAGE_PNG, kind: "image" },
      ]);
      expect(saveMediaBufferMock).toHaveBeenCalledExactlyOnceWith(
        data,
        CONTENT_TYPE_IMAGE_PNG,
        "inbound",
        data.length,
      );
    });

    it.each(["AA", "A!AA", "A\nA=="])(
      "keeps malformed inline base64 %s pathless without consuming the budget",
      async (payload) => {
        const logger = { warn: vi.fn() };
        await expect(
          downloadMSTeamsAttachments(
            buildDownloadParams(
              createHtmlImageAttachments([
                `data:image/png;base64,${payload}`,
                "data:image/png;base64,AQID",
              ]),
              { maxBytes: 3, logger },
            ),
          ),
        ).resolves.toEqual([
          { kind: "image" },
          { path: SAVED_PNG_PATH, contentType: CONTENT_TYPE_IMAGE_PNG, kind: "image" },
        ]);
        expect(detectMimeMock).toHaveBeenCalledOnce();
        expect(saveMediaBufferMock.mock.calls.map(([data]) => data)).toEqual([
          Buffer.from([1, 2, 3]),
        ]);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.each(["successful save", "MIME rejection", "MIME error", "save error"])(
      "keeps the inline budget after %s and leaves room after cumulative rejection",
      async (failure) => {
        const logger = { warn: vi.fn() };
        const error = new Error("inline processing failed");
        if (failure === "MIME rejection") {
          detectMimeMock.mockResolvedValueOnce(CONTENT_TYPE_APPLICATION_ZIP);
        } else if (failure === "MIME error") {
          detectMimeMock.mockRejectedValueOnce(error);
        } else if (failure === "save error") {
          saveMediaBufferMock.mockRejectedValueOnce(error);
        }
        const media = await downloadMSTeamsAttachments(
          buildDownloadParams(
            createHtmlImageAttachments([
              "data:image/png;base64,aGVsbG8=",
              "data:image/png;base64,QUJDRA==",
              "data:image/png;base64,AQID",
            ]),
            { maxBytes: 8, logger },
          ),
        );

        const savedImage = {
          path: SAVED_PNG_PATH,
          contentType: CONTENT_TYPE_IMAGE_PNG,
          kind: "image",
        };
        expect(media).toEqual([
          failure === "successful save" ? savedImage : { kind: "image" },
          { kind: "image" },
          savedImage,
        ]);
        expect(detectMimeMock).toHaveBeenCalledTimes(2);
        expect(saveMediaBufferMock.mock.calls.map(([data]) => data)).toEqual(
          failure === "successful save" || failure === "save error"
            ? [Buffer.from("hello"), Buffer.from([1, 2, 3])]
            : [Buffer.from([1, 2, 3])],
        );
        if (failure === "MIME error" || failure === "save error") {
          expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
            "msteams inline attachment decode failed",
            { error: error.message },
          );
        } else {
          expect(logger.warn).not.toHaveBeenCalled();
        }
      },
    );

    it("keeps captured inline bytes while a leading remote download is pending", async () => {
      const started = createDeferred<void>();
      const response = createDeferred<Response>();
      const firstInline = createHtmlAttachment(buildHtmlImageTag("data:image/png;base64,AQID"));
      const secondInline = createHtmlAttachment(buildHtmlImageTag("data:image/png;base64,BAUG"));
      const fetchMock = vi.fn(async () => {
        started.resolve();
        return await response.promise;
      });
      const pending = downloadMSTeamsAttachments(
        buildDownloadParams(
          [...createPdfAttachments(TEST_URL_DOC_PDF), firstInline, secondInline],
          { fetchFn: asFetchFn(fetchMock) },
        ),
      );

      try {
        await Promise.race([started.promise, pending]);
        expect(fetchMock).toHaveBeenCalledOnce();
        firstInline.content = buildHtmlImageTag("data:image/png;base64,BwgJ");
        secondInline.content = buildHtmlImageTag("data:image/png;base64,CgsM");
      } finally {
        response.resolve(createBufferResponse(PDF_BUFFER, CONTENT_TYPE_APPLICATION_PDF));
      }

      await expect(pending).resolves.toEqual([
        { path: SAVED_PDF_PATH, contentType: CONTENT_TYPE_APPLICATION_PDF, kind: "document" },
        { path: SAVED_PNG_PATH, contentType: CONTENT_TYPE_IMAGE_PNG, kind: "image" },
        { path: SAVED_PNG_PATH, contentType: CONTENT_TYPE_IMAGE_PNG, kind: "image" },
      ]);
      expect(saveMediaBufferMock.mock.calls.map(([data]) => data)).toEqual([
        Buffer.from([1, 2, 3]),
        Buffer.from([4, 5, 6]),
      ]);
    });

    it("preserves the advertised image kind when an inline URL has an opaque MIME", async () => {
      const media = await downloadAttachmentsWithFetch(
        createHtmlImageAttachments([createTestUrl("opaque")]),
        createOkFetchMock("application/octet-stream", "opaque"),
      );

      expectSingleMedia(media, { path: SAVED_PNG_PATH, kind: "image" });
    });

    it("preserves HTML-referenced attachments as aligned type-only facts", async () => {
      const media = await downloadMSTeamsAttachments(
        buildDownloadParams([createHtmlAttachment('<attachment id="graph-file-1"></attachment>')]),
      );

      expect(media).toEqual([{ kind: "document", sourceId: "graph-file-1" }]);
    });

    it("skips auth retries when the host is not in auth allowlist", async () => {
      const tokenProvider = createTokenProvider();
      const fetchMock = createAuthAwareImageFetchMock({
        unauthStatus: 403,
        unauthBody: "forbidden",
      });
      const media = await downloadAttachmentsWithFetch(
        createImageAttachments(createUrlForHost(AZUREEDGE_HOST, "img")),
        fetchMock,
        { tokenProvider, allowHosts: [AZUREEDGE_HOST], authAllowHosts: [GRAPH_HOST] },
      );
      expectAttachmentMediaLength(media, 1);
      expect(tokenProvider.getAccessToken).not.toHaveBeenCalled();
    });

    describe("Graph token on sender-written URLs", () => {
      const OTHER_CHAT_MESSAGES_URL = `https://${GRAPH_HOST}/v1.0/chats/19%3Aother%40thread.v2/messages`;
      const INLINE_IMAGE_URL = `https://${GRAPH_HOST}/v1.0/chats/19%3Achat%40thread.v2/messages/171/hostedContents/aWQ9/$value`;
      const graphOptions = { allowHosts: [GRAPH_HOST], authAllowHosts: [GRAPH_HOST] };

      it.each([
        [
          "attachment contentUrl",
          createContentUrlAttachments("application/octet-stream", OTHER_CHAT_MESSAGES_URL),
        ],
        ["inline image src", createHtmlImageAttachments([OTHER_CHAT_MESSAGES_URL])],
      ])(
        "sends no token to another chat's messages named by an %s",
        async (_label, attachments) => {
          const tokenProvider = createTokenProvider();
          const fetchMock = createAuthAwareImageFetchMock({
            unauthStatus: 401,
            unauthBody: "unauthorized",
          });

          const media = await downloadAttachmentsWithFetch(attachments, fetchMock, {
            ...graphOptions,
            tokenProvider,
          });

          expect(media.some((item) => item.path)).toBe(false);
          expect(tokenProvider.getAccessToken).not.toHaveBeenCalled();
          expect(
            fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("Authorization")),
          ).toEqual([null]);
        },
      );

      it("still sends the token to a message inline image", async () => {
        const tokenProvider = createTokenProvider();
        const fetchMock = createAuthAwareImageFetchMock({
          unauthStatus: 401,
          unauthBody: "unauthorized",
        });

        const media = await downloadAttachmentsWithFetch(
          createHtmlImageAttachments([INLINE_IMAGE_URL]),
          fetchMock,
          { ...graphOptions, tokenProvider },
        );

        expectSingleMedia(media, { path: SAVED_PNG_PATH, kind: "image" });
        expect(tokenProvider.getAccessToken).toHaveBeenCalledOnce();
      });
    });

    it("follows an authenticated redirect through guarded fetch", async () => {
      const redirectedUrl = createTestUrl("redirected.png");
      const tokenProvider = createTokenProvider();
      const fetchMock = vi.fn(async (url: string, opts?: RequestInit) => {
        const hasAuth = Boolean(new Headers(opts?.headers).get("Authorization"));
        if (url === TEST_URL_IMAGE) {
          return hasAuth
            ? createRedirectResponse(redirectedUrl)
            : createTextResponse("unauthorized", 401);
        }
        if (url === redirectedUrl) {
          return createBufferResponse(PNG_BUFFER, CONTENT_TYPE_IMAGE_PNG);
        }
        return createNotFoundResponse();
      });

      const media = await downloadAttachmentsWithFetch(
        createImageAttachments(TEST_URL_IMAGE),
        fetchMock,
        { tokenProvider, authAllowHosts: [TEST_HOST] },
      );

      expectAttachmentMediaLength(media, 1);
      expect(tokenProvider.getAccessToken).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls.map(([calledUrl]) => calledUrl)).toEqual([
        TEST_URL_IMAGE,
        TEST_URL_IMAGE,
        redirectedUrl,
      ]);
      expect(
        fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("Authorization")),
      ).toEqual([null, "Bearer token", "Bearer token"]);
      for (const [, init] of fetchMock.mock.calls) {
        expect(init).toHaveProperty("dispatcher");
        expect(init?.redirect).toBe("manual");
      }
    });

    it("returns the final auth failure with a readable response body", async () => {
      let authAttempt = 0;
      let observedStatus = 0;
      let observedBodyUsed = true;
      let observedBody = "";
      const tokenProvider = createTokenProvider((scope) => `token:${scope}`);
      const fetchMock = vi.fn(async (_url: string, opts?: RequestInit) => {
        if (!new Headers(opts?.headers).has("Authorization")) {
          return createTextResponse("initial unauthorized", 401);
        }
        authAttempt += 1;
        return createTextResponse(`auth failure ${authAttempt}`, 403);
      });
      saveResponseMediaMock.mockImplementationOnce(async (response: Response) => {
        observedStatus = response.status;
        observedBodyUsed = response.bodyUsed;
        observedBody = await response.text();
        throw new Error(`HTTP ${response.status}`);
      });

      const media = await downloadAttachmentsWithFetch(
        createImageAttachments(TEST_URL_IMAGE),
        fetchMock,
        { tokenProvider, authAllowHosts: [TEST_HOST] },
      );

      expect(media).toEqual([{ kind: "image" }]);
      expect(tokenProvider.getAccessToken).toHaveBeenCalledOnce();
      expect(observedStatus).toBe(403);
      expect(observedBodyUsed).toBe(false);
      expect(observedBody).toBe("auth failure 1");
    });

    describe("one token per host, from the configured cloud", () => {
      const cloudTokenProvider = (cloud: MSTeamsCloudName) =>
        createMSTeamsTokenProvider({
          tokenProvider: { getAppToken: vi.fn(async (scope: string) => `token:${scope}`) },
          cloud: cloudFromName(cloud),
        });
      const GRAPH_TOKEN = "Bearer token:https://graph.microsoft.com/.default";
      const inlineImageUrl = (host: string) =>
        `https://${host}/v1.0/chats/19%3Achat%40thread.v2/messages/171/hostedContents/aWQ9/$value`;
      const authHeaders = (fetchMock: { mock: { calls: unknown[][] } }) =>
        fetchMock.mock.calls.map(([input, init]) => [
          new URL(resolveRequestUrl(input as RequestInfo | URL)).hostname,
          new Headers((init as RequestInit | undefined)?.headers).get("Authorization"),
        ]);
      const downloadWithCloud = (
        attachments: MSTeamsAttachments,
        fetchMock: unknown,
        cloud: MSTeamsCloudName = "Public",
      ) =>
        downloadMSTeamsAttachments(
          buildDownloadParams(attachments, {
            allowHosts: undefined,
            tokenProvider: cloudTokenProvider(cloud),
            fetchFn: asFetchFn(fetchMock),
          }),
        );

      it.each([
        {
          cloud: "Public",
          graphHost: "graph.microsoft.com",
          sharePointHost: "contoso.sharepoint.com",
        },
        {
          cloud: "USGov",
          graphHost: "graph.microsoft.us",
          sharePointHost: "contoso.sharepoint.us",
        },
        {
          cloud: "USGovDoD",
          graphHost: "dod-graph.microsoft.us",
          sharePointHost: "contoso.sharepoint.us",
        },
      ] as const)(
        "downloads $cloud inline images and file shares with that cloud's Graph token",
        async ({ cloud, graphHost, sharePointHost }) => {
          const graphToken = `Bearer token:https://${graphHost}/.default`;
          const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = resolveRequestUrl(input);
            if (new URL(url).hostname !== graphHost) {
              return createNotFoundResponse();
            }
            if (new Headers(init?.headers).get("Authorization") !== graphToken) {
              return createTextResponse("unauthorized", 401);
            }
            return url.includes("/shares/")
              ? createBufferResponse(PDF_BUFFER, CONTENT_TYPE_APPLICATION_PDF)
              : createBufferResponse(PNG_BUFFER, CONTENT_TYPE_IMAGE_PNG);
          });
          detectMimeMock.mockResolvedValueOnce(CONTENT_TYPE_APPLICATION_PDF);

          const media = await downloadWithCloud(
            [
              {
                contentType: "reference",
                contentUrl: `https://${sharePointHost}/personal/user/Documents/report.pdf`,
                name: "report.pdf",
              },
              ...createHtmlImageAttachments([inlineImageUrl(graphHost)]),
            ],
            fetchMock,
            cloud,
          );

          expect(media.map((item) => item.path)).toEqual([SAVED_PDF_PATH, SAVED_PNG_PATH]);
          expect(new Set(authHeaders(fetchMock).map(([, auth]) => auth))).toEqual(
            new Set([null, graphToken]),
          );
        },
      );

      it.each([
        {
          cloud: "Public",
          connectorHost: "smba.trafficmanager.net",
          botScope: "api.botframework.com",
        },
        {
          cloud: "China",
          connectorHost: "smba.botframework.azure.cn",
          botScope: "api.botframework.azure.cn",
        },
      ] as const)(
        "sends only the $cloud Bot Framework token to the Bot Connector, also when it fails",
        async ({ cloud, connectorHost, botScope }) => {
          const botToken = `Bearer token:https://${botScope}/.default`;
          const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const auth = new Headers(init?.headers).get("Authorization");
            if (!auth) {
              return createTextResponse("unauthorized", 401);
            }
            return resolveRequestUrl(input).includes("pasted") && auth === botToken
              ? createBufferResponse(PNG_BUFFER, CONTENT_TYPE_IMAGE_PNG)
              : createNotFoundResponse();
          });

          const media = await downloadWithCloud(
            createHtmlImageAttachments([
              `https://${connectorHost}/teams/v3/attachments/pasted/views/original`,
              `https://${connectorHost}/teams/v3/attachments/missing/views/original`,
            ]),
            fetchMock,
            cloud,
          );

          expect(media.map((item) => item.path)).toEqual([SAVED_PNG_PATH, undefined]);
          expect(authHeaders(fetchMock)).toEqual([
            [connectorHost, null],
            [connectorHost, botToken],
            [connectorHost, null],
            [connectorHost, botToken],
          ]);
        },
      );

      it("sends only the Graph token to Graph, also when Graph refuses it", async () => {
        const fetchMock = vi.fn(async () => createTextResponse("unauthorized", 401));

        await downloadWithCloud(
          [
            {
              contentType: "reference",
              contentUrl: "https://contoso.sharepoint.com/personal/user/Documents/report.pdf",
              name: "report.pdf",
            },
          ],
          fetchMock,
        );

        expect(authHeaders(fetchMock)).toEqual([
          ["graph.microsoft.com", null],
          ["graph.microsoft.com", GRAPH_TOKEN],
        ]);
      });

      it("sends a public-cloud bot's tokens to no other cloud's hosts", async () => {
        const fetchMock = vi.fn(async () => createTextResponse("unauthorized", 401));

        await downloadWithCloud(
          createHtmlImageAttachments([
            "https://api.botframework.azure.cn/teams/v3/attachments/a/views/original",
            inlineImageUrl("graph.microsoft.us"),
          ]),
          fetchMock,
        );

        expect(authHeaders(fetchMock)).toEqual([
          ["api.botframework.azure.cn", null],
          ["graph.microsoft.us", null],
        ]);
      });
    });

    it("skips urls outside the allowlist", async () => {
      const fetchMock = vi.fn();
      const media = await downloadAttachmentsWithFetch(
        createImageAttachments(TEST_URL_OUTSIDE_ALLOWLIST),
        fetchMock,
        {
          allowHosts: [GRAPH_HOST],
        },
        { expectFetchCalled: false },
      );

      expectAttachmentMediaLength(media, 1);
      expect(media[0]).toEqual({ kind: "image" });
    });

    describe("OneDrive/SharePoint shared links", () => {
      const GRAPH_SHARES_URL_PREFIX = `https://${GRAPH_HOST}/v1.0/shares/`;
      const DEFAULT_GRAPH_ALLOW_HOSTS = [GRAPH_HOST];
      const PDF_PAYLOAD = Buffer.from("pdf-bytes");

      const createGraphSharesFetchMock = () =>
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = resolveRequestUrl(input);
          const auth = new Headers(init?.headers).get("Authorization");
          if (url.startsWith(GRAPH_SHARES_URL_PREFIX)) {
            if (!auth) {
              return createTextResponse("unauthorized", 401);
            }
            return createBufferResponse(PDF_PAYLOAD, CONTENT_TYPE_APPLICATION_PDF);
          }
          return createNotFoundResponse();
        });

      it.each([
        {
          label: "SharePoint URL",
          contentUrl: "https://contoso.sharepoint.com/personal/user/Documents/report.pdf",
        },
        {
          label: "OneDrive 1drv.ms URL",
          contentUrl: "https://1drv.ms/b/s!AkxYabcdefg",
        },
        {
          label: "OneDrive onedrive.live.com URL",
          contentUrl: "https://onedrive.live.com/share/file",
        },
      ])("routes $label through Graph shares endpoint", async ({ contentUrl }) => {
        const tokenProvider = createTokenProvider();
        const fetchMock = createGraphSharesFetchMock();
        detectMimeMock.mockResolvedValueOnce(CONTENT_TYPE_APPLICATION_PDF);
        saveMediaBufferMock.mockResolvedValueOnce({
          id: "saved.pdf",
          path: SAVED_PDF_PATH,
          size: Buffer.byteLength(PDF_PAYLOAD),
          contentType: CONTENT_TYPE_APPLICATION_PDF,
        });

        const media = await downloadMSTeamsAttachments(
          buildDownloadParams(
            [
              {
                contentType: "reference",
                contentUrl,
                name: "report.pdf",
              },
            ],
            {
              tokenProvider,
              allowHosts: DEFAULT_GRAPH_ALLOW_HOSTS,
              authAllowHosts: DEFAULT_GRAPH_ALLOW_HOSTS,
              fetchFn: asFetchFn(fetchMock),
            },
          ),
        );

        expectAttachmentMediaLength(media, 1);
        expect(media[0]?.path).toBe(SAVED_PDF_PATH);
        // The only host that should be fetched is graph.microsoft.com.
        const calledUrls = (fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).map(
          ([input]) => resolveRequestUrl(input),
        );
        expect(calledUrls.length).toBeGreaterThan(0);
        for (const url of calledUrls) {
          expect(url.startsWith(GRAPH_SHARES_URL_PREFIX)).toBe(true);
        }
        // Graph scope token was acquired for the shares fetch.
        expect(tokenProvider.getAccessToken).toHaveBeenCalled();
      });
    });

    describe("error logging (issue #63396)", () => {
      // Before this fix, fetch failures were swallowed by empty `catch {}`
      // blocks, leaving operators with no signal that SharePoint downloads
      // were silently failing on Node 24+. These tests pin the logger contract
      // so the regression cannot return.
      it("invokes logger.warn when a remote media download fails", async () => {
        const logger = { warn: vi.fn(), error: vi.fn() };
        const fetchMock = vi.fn(async () => createTextResponse("server error", 500));

        const media = await downloadMSTeamsAttachments(
          buildDownloadParams(createImageAttachments(TEST_URL_IMAGE), {
            fetchFn: asFetchFn(fetchMock),
            logger,
          }),
        );

        expectAttachmentMediaLength(media, 1);
        expect(media[0]).toEqual({ kind: "image" });

        // Migration inlines host + error into the message text — the structured
        // meta object was being dropped by the logger formatter pre-migration.
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/msteams attachment download failed.*host=.*error=.*HTTP 500/),
        );
      });
    });
  });
});
