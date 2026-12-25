import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  clearManagedPluginCatalogCache,
  prepareInstalledClawHubRelease,
  resolveInstalledPluginPresentation,
} from "../plugins/management-catalog.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createTestGatewayHttpServer } from "./http-server.test-support.js";

const mocks = vi.hoisted(() => ({
  fetchMetadata: vi.fn<typeof fetch>(),
  readRemoteMediaBuffer: vi.fn(),
  resolveIconSource: vi.fn(),
}));

vi.mock("./http-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./http-utils.js")>()),
  authorizeControlUiReadRequestOrReply: () => ({
    authMethod: "token",
    operatorScopes: ["operator.admin", "operator.read"],
  }),
}));

vi.mock("../media/fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/fetch.js")>()),
  readRemoteMediaBuffer: (...args: unknown[]) => mocks.readRemoteMediaBuffer(...args),
}));

vi.mock("../media/image-ops.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/image-ops.js")>()),
  createImageProcessor: () => ({
    encode: async () => ({ data: Buffer.from("normalized-png") }),
  }),
}));

vi.mock("../plugins/management-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/management-service.js")>()),
  resolveManagedPluginIconSources: (...args: unknown[]) => mocks.resolveIconSource(...args),
}));

const { clearPluginIconCacheForTest, handlePluginIconHttpRequest } =
  await import("./plugin-icon-http.js");

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zb0YAAAAASUVORK5CYII=",
  "base64",
);
const packageName = "@acme/calendar";
const source = { kind: "clawhub", baseUrl: "https://clawhub.ai", packageName };
const packageUrl = "https://cdn.example.test/package.png";
const publisherUrl = "https://cdn.example.test/publisher.png";
const metadataUrl = "https://clawhub.ai/api/v1/packages/%40acme%2Fcalendar";
const realFetch = globalThis.fetch;
const fixtureDirs = useAutoCleanupTempDirTracker(afterAll);
const iconFixtureDir = fixtureDirs.make("openclaw-plugin-clawhub-icon-");
const localIconPath = path.join(iconFixtureDir, "icon.png");
const localSource = { kind: "file", path: localIconPath, rootPath: iconFixtureDir };
const imageResult = { buffer: PNG_BYTES, contentType: "image/png" };
const metadata = (icon: string | null = packageUrl) =>
  Response.json({ package: { name: packageName, icon }, owner: { image: publisherUrl } });
const server = createTestGatewayHttpServer((req, res) =>
  handlePluginIconHttpRequest(req, res, {
    auth: { mode: "token", token: "test-token", allowTailscale: false },
    config: {},
  }),
);
let port = 0;

beforeAll(async () => {
  port = await server.listen();
});

afterAll(() => server.close());

beforeEach(() => {
  clearPluginIconCacheForTest();
  clearManagedPluginCatalogCache();
  vi.clearAllMocks();
  writeFileSync(localIconPath, PNG_BYTES);
  mocks.resolveIconSource.mockReset().mockResolvedValue([source]);
  mocks.fetchMetadata.mockReset().mockImplementation(async () => metadata());
  mocks.readRemoteMediaBuffer.mockReset().mockResolvedValue(imageResult);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (
        url.href === metadataUrl ||
        url.href === `${metadataUrl}/versions/1.0.0` ||
        `${url.origin}${url.pathname}` === `${metadataUrl}/versions`
      ) {
        return mocks.fetchMetadata(input, init);
      }
      if (url.origin === `http://127.0.0.1:${port}`) {
        return realFetch(input, init);
      }
      throw new Error(`Unexpected icon fixture request: ${url.origin}${url.pathname}`);
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

async function request(method = "GET", etag?: string | null) {
  const response = await fetch(`http://127.0.0.1:${port}/__openclaw__/plugin-icon/calendar`, {
    method,
    headers: { Authorization: "Bearer test-token", ...(etag ? { "If-None-Match": etag } : {}) },
  });
  await response.arrayBuffer();
  return response;
}

function expectPublicVersionAndPublisher() {
  expect(
    mocks.fetchMetadata.mock.calls.map(([input]) =>
      input instanceof Request ? input.url : String(input),
    ),
  ).toEqual([`${metadataUrl}/versions/1.0.0`, metadataUrl]);
  for (const [, options] of mocks.fetchMetadata.mock.calls) {
    expect(new Headers(options?.headers).has("Authorization")).toBe(false);
  }
}

function expectPublicMetadataRequest(expectedUrl = metadataUrl) {
  expect(mocks.fetchMetadata).toHaveBeenCalledOnce();
  const call = mocks.fetchMetadata.mock.calls[0];
  const input = call?.[0];
  expect(input instanceof Request ? input.url : input instanceof URL ? input.href : input).toBe(
    expectedUrl,
  );
  expect(new Headers(call?.[1]?.headers).has("Authorization")).toBe(false);
}

describe("ClawHub branding through the public icon route", () => {
  const releaseIcon = (installRecordHash: string, iconUrl?: string) => ({
    kind: "clawhub-release",
    installRecordHash,
    iconUrl,
    file: localSource,
  });

  it("prefers the exact release icon and revalidates the stable route after an update", async () => {
    const url = "https://cdn.example.test/calendar.svg";
    const svg = (version: number) => ({
      buffer: Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg"><title>v${version}</title></svg>`,
      ),
      contentType: "image/svg+xml",
    });
    mocks.resolveIconSource.mockResolvedValue([releaseIcon("first-install", url)]);
    mocks.readRemoteMediaBuffer.mockResolvedValueOnce(svg(1)).mockResolvedValueOnce(svg(2));

    const first = await request();
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/svg+xml");
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    const etag = first.headers.get("etag");
    expect((await request("HEAD", etag)).status).toBe(304);
    expect(mocks.readRemoteMediaBuffer).toHaveBeenCalledOnce();
    expect(mocks.readRemoteMediaBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ url, requireHttps: true }),
    );

    mocks.resolveIconSource.mockResolvedValue([releaseIcon("second-install", url)]);
    const updated = await request("GET", etag);
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).not.toBe(etag);
    expect(mocks.readRemoteMediaBuffer).toHaveBeenCalledTimes(2);
    expect(mocks.fetchMetadata).not.toHaveBeenCalled();
  });

  it.each(["offline", "invalid payload", "no release URL"])(
    "uses only the installed file when the exact release image is unavailable: %s",
    async (reason) => {
      const url = reason === "no release URL" ? undefined : packageUrl;
      mocks.resolveIconSource.mockResolvedValue([releaseIcon("first-install", url)]);
      if (reason === "offline") {
        mocks.readRemoteMediaBuffer.mockRejectedValue(new Error("offline"));
      } else {
        mocks.readRemoteMediaBuffer.mockResolvedValue({
          ...imageResult,
          buffer: Buffer.from("invalid"),
        });
      }
      const first = await request();
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe("image/png");
      expect(first.headers.get("cache-control")).toBe("private, no-cache");

      writeFileSync(localIconPath, "no valid local fallback in this release");
      mocks.resolveIconSource.mockResolvedValue([releaseIcon("second-install", url)]);
      expect((await request("GET", first.headers.get("etag"))).status).toBe(404);
      expect(mocks.readRemoteMediaBuffer).toHaveBeenCalledTimes(url ? 2 : 0);
      expect(mocks.fetchMetadata).not.toHaveBeenCalled();
    },
  );

  it("rejects a different returned package identity before fetching an image", async () => {
    mocks.fetchMetadata.mockImplementation(async () =>
      Response.json({ package: { name: "@other/calendar", icon: packageUrl } }),
    );

    expect((await request()).status).toBe(404);
    expect(mocks.readRemoteMediaBuffer).not.toHaveBeenCalled();
    expectPublicMetadataRequest();
  });

  it.each(["release", "local", "publisher"] as const)(
    "uses %s artwork in legacy priority order",
    async (expected) => {
      const digest = "a".repeat(64);
      const legacyRelease = {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity: digest,
        pinned: true,
      };
      const releaseUrl = `${source.baseUrl}/api/v1/skill-icons/${"b".repeat(64)}`;
      mocks.resolveIconSource.mockResolvedValue(
        expected === "release"
          ? [releaseIcon("prepared-install", releaseUrl)]
          : [
              {
                ...source,
                legacyRelease,
                file: expected === "publisher" ? undefined : localSource,
              },
            ],
      );
      mocks.fetchMetadata.mockImplementation(async () =>
        Response.json({
          package: {
            name: packageName,
            family: "bundle-plugin",
            latestVersion: "2.0.0",
            icon: packageUrl,
          },
          version: {
            version: "1.0.0",
            sha256hash: digest,
            icon: expected === "release" ? releaseUrl : undefined,
          },
          owner: { image: publisherUrl },
        }),
      );
      expect((await request()).status).toBe(200);
      if (expected === "publisher") {
        expectPublicVersionAndPublisher();
      } else {
        expect(mocks.fetchMetadata).not.toHaveBeenCalled();
      }
      expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual(
        expected === "local" ? [] : [expected === "release" ? releaseUrl : publisherUrl],
      );
    },
  );

  it("keeps publisher-only art for a current files-only ZIP", async () => {
    mocks.resolveIconSource.mockResolvedValue([
      {
        ...source,
        legacyRelease: {
          baseUrl: source.baseUrl,
          packageName,
          version: "1.0.0",
          integrity: "a".repeat(64),
          artifactKind: "legacy-zip",
          pinned: true,
        },
      },
    ]);
    mocks.fetchMetadata.mockImplementation(async () =>
      Response.json({
        package: { name: packageName, family: "bundle-plugin", latestVersion: "1.0.0" },
        owner: { image: publisherUrl },
        version: { version: "1.0.0", files: [{ path: "plugin.json", sha256: "b".repeat(64) }] },
      }),
    );
    expect((await request()).status).toBe(200);
    expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
      publisherUrl,
    ]);
  });

  it("keeps package art for the current files-only ZIP without trusting release-specific art", async () => {
    mocks.resolveIconSource.mockResolvedValue([
      {
        ...source,
        legacyRelease: {
          baseUrl: source.baseUrl,
          packageName,
          version: "1.0.0",
          integrity: "a".repeat(64),
          artifactKind: "legacy-zip",
          pinned: true,
        },
      },
    ]);
    mocks.fetchMetadata.mockImplementation(async () =>
      Response.json({
        package: {
          name: packageName,
          family: "bundle-plugin",
          latestVersion: "1.0.0",
          icon: packageUrl,
        },
        version: {
          version: "1.0.0",
          sha256hash: null,
          files: [{ path: "plugin.json", sha256: "a".repeat(64) }],
          icon: "https://cdn.example.test/release.png",
        },
      }),
    );
    expect((await request()).status).toBe(200);
    expectPublicVersionAndPublisher();
    expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
      packageUrl,
    ]);
  });

  it.each([
    [packageName, "1.0.0", 200, "a", publisherUrl, packageUrl],
    [packageName, "2.0.0", 404, "a", publisherUrl, undefined],
    [packageName, "1.0.0", 404, "b", undefined, undefined],
    [packageName, "1.0.0", 200, "b", publisherUrl, publisherUrl],
    [packageName, undefined, 404, "a", publisherUrl, undefined],
    ["@other/calendar", "1.0.0", 404, "a", publisherUrl, undefined],
  ] as const)(
    "restricts package art to the verified release: %s@%s status %i digest %s",
    async (name, latestVersion, status, digest, avatar, expectedUrl) => {
      mocks.resolveIconSource.mockResolvedValue([
        {
          ...source,
          legacyRelease: {
            baseUrl: source.baseUrl,
            packageName,
            version: "1.0.0",
            integrity: "a".repeat(64),
            pinned: true,
          },
        },
      ]);
      mocks.fetchMetadata.mockImplementation(async () =>
        Response.json({
          package: { name, family: "bundle-plugin", latestVersion, icon: packageUrl },
          version: { version: latestVersion, sha256hash: digest.repeat(64) },
          owner: { image: avatar },
        }),
      );
      const response = await request();
      expect(response.status).toBe(status);
      if (name === packageName && latestVersion === "1.0.0") {
        expectPublicVersionAndPublisher();
      } else {
        expectPublicMetadataRequest(`${metadataUrl}/versions/1.0.0`);
      }
      expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual(
        expectedUrl ? [expectedUrl] : [],
      );
      if (status === 200) {
        expect(response.headers.get("cache-control")).toBe("private, no-cache");
      }
    },
  );

  it.each([
    [null, "publisher"],
    [`/api/v1/skill-icons/${"a".repeat(64)}`, "publisher"],
    [packageUrl, "publisher"],
    [packageUrl, "package"],
    [packageUrl, "missing"],
  ] as const)(
    "tries local, package %s, then publisher images and caches the %s result",
    async (icon, outcome) => {
      writeFileSync(localIconPath, "invalid local image");
      mocks.resolveIconSource.mockResolvedValue([localSource, source]);
      mocks.fetchMetadata.mockImplementation(async () => metadata(icon));
      mocks.readRemoteMediaBuffer.mockImplementation(async ({ url }) => {
        if (outcome === "missing" || (outcome === "publisher" && url !== publisherUrl)) {
          throw new Error("Image unavailable");
        }
        return imageResult;
      });

      const response = await request();
      expect(response.status).toBe(outcome === "missing" ? 404 : 200);
      expectPublicMetadataRequest();
      const iconUrl = icon?.startsWith("/") ? `https://clawhub.ai${icon}` : icon;
      expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual(
        outcome === "package" ? [iconUrl] : [...(iconUrl ? [iconUrl] : []), publisherUrl],
      );
      if (outcome !== "missing") {
        const cached = await request("HEAD");
        expect(cached.status).toBe(200);
        expect(cached.headers.get("etag")).toBe(response.headers.get("etag"));
        expect(mocks.fetchMetadata).toHaveBeenCalledOnce();
      }
    },
  );
});

it("does not borrow newer package art for an installed release without artwork", async () => {
  mocks.resolveIconSource.mockResolvedValue([{ ...source, publisherOnly: true }]);
  expect((await request()).status).toBe(200);
  expectPublicMetadataRequest();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    publisherUrl,
  ]);
});

it("uses only publisher fallback after the saved URL and installed file both fail", async () => {
  const saved = "https://cdn.example.test/gone.png";
  writeFileSync(localIconPath, "invalid");
  mocks.resolveIconSource.mockResolvedValue([
    { kind: "clawhub-release", installRecordHash: "saved", iconUrl: saved, file: localSource },
    { ...source, publisherOnly: true },
  ]);
  mocks.readRemoteMediaBuffer
    .mockRejectedValueOnce(new Error("404"))
    .mockResolvedValueOnce(imageResult);
  expect((await request()).status).toBe(200);
  expectPublicMetadataRequest();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    saved,
    publisherUrl,
  ]);
});

it("serves installed artwork before legacy discovery and switches to prepared release art", async () => {
  const legacyRelease = {
    baseUrl: source.baseUrl,
    packageName,
    version: "1.0.0",
    integrity: "a".repeat(64),
    pinned: true,
  };
  mocks.resolveIconSource.mockResolvedValue([{ ...source, legacyRelease, file: localSource }]);
  mocks.fetchMetadata.mockRejectedValue(new Error("offline"));
  expect((await request()).status).toBe(200);
  expect(mocks.fetchMetadata).not.toHaveBeenCalled();
  const url = "https://cdn.example.test/verified.png";
  mocks.resolveIconSource.mockResolvedValue([
    { kind: "clawhub-release", installRecordHash: "recovered", iconUrl: url, file: localSource },
  ]);
  expect((await request()).status).toBe(200);
  expect(mocks.readRemoteMediaBuffer).toHaveBeenCalledWith(expect.objectContaining({ url }));
});

it("serves only publisher art when public history omits an installed candidate", async () => {
  mocks.resolveIconSource.mockResolvedValue([
    {
      ...source,
      legacyRelease: {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity: "a".repeat(64),
        pinned: false,
      },
    },
  ]);
  mocks.fetchMetadata.mockImplementation(async (input) =>
    new URL(input instanceof Request ? input.url : input).pathname.endsWith("/versions")
      ? Response.json({ items: [{ version: "1.0.0" }], nextCursor: null })
      : Response.json({
          package: {
            name: packageName,
            latestVersion: "1.0.0",
            icon: packageUrl,
            stats: { versions: 2 },
          },
          owner: { image: publisherUrl },
        }),
  );
  const result = await request();
  expect(
    mocks.fetchMetadata.mock.calls.map(
      ([input]) => (input instanceof Request ? input.url : String(input)).split("?")[0],
    ),
  ).toEqual([metadataUrl, `${metadataUrl}/versions`]);
  expect(result.status).toBe(200);
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    publisherUrl,
  ]);
});

it.each([
  [packageName, "removed"],
  ["@other/calendar", "removed"],
  [packageName, "timeout"],
  ["@other/calendar", "timeout"],
] as const)(
  "checks publisher identity for %s after a pinned release failure: %s",
  async (name, failure) => {
    mocks.resolveIconSource.mockResolvedValue([
      {
        ...source,
        legacyRelease: {
          baseUrl: source.baseUrl,
          packageName,
          version: "1.0.0",
          integrity: "a".repeat(64),
          pinned: true,
        },
      },
    ]);
    const deadline = new AbortController();
    const timeout =
      failure === "timeout"
        ? vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal)
        : undefined;
    mocks.fetchMetadata.mockImplementation(async (input) => {
      if ((input instanceof Request ? input.url : String(input)) === metadataUrl) {
        return Response.json({
          package: {
            name,
            latestVersion: failure === "timeout" ? "1.0.0" : "2.0.0",
            icon: packageUrl,
          },
          owner: { image: publisherUrl },
        });
      }
      if (failure === "timeout") {
        deadline.abort(new DOMException("Timed out", "TimeoutError"));
        throw deadline.signal.reason;
      }
      return new Response("Removed", { status: 404 });
    });
    const result = await request().finally(() => timeout?.mockRestore());
    expect(result.status).toBe(name === packageName ? 200 : 404);
    expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual(
      name === packageName ? [publisherUrl] : [],
    );
    expectPublicVersionAndPublisher();
  },
);

it.each([
  ["1.0.0", undefined, packageUrl],
  ["1.0.0", publisherUrl, packageUrl],
  ["2.0.0", publisherUrl, publisherUrl],
  [undefined, publisherUrl, publisherUrl],
  ["2.0.0", undefined, undefined],
] as const)(
  "keeps prepared package art scoped to the installed release (latest %s, avatar %s)",
  async (latestVersion, avatar, expectedUrl) => {
    mocks.resolveIconSource.mockResolvedValue([{ ...source, verifiedVersion: "1.0.0" }]);
    mocks.fetchMetadata.mockImplementation(async () =>
      Response.json({
        package: { name: packageName, latestVersion, icon: packageUrl },
        owner: { image: avatar },
      }),
    );
    const response = await request();
    expect(response.status).toBe(expectedUrl ? 200 : 404);
    expectPublicMetadataRequest();
    expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual(
      expectedUrl ? [expectedUrl] : [],
    );
    if (expectedUrl) {
      expect(response.headers.get("cache-control")).toBe("private, no-cache");
    }
  },
);

it.each([false, true])(
  "overlaps publisher metadata with a slow saved icon and waits before loading the avatar (missing file: %s)",
  async (missingFile) => {
    const saved = "https://cdn.example.test/saved.png";
    const image = Promise.withResolvers<typeof imageResult>();
    const started = Promise.withResolvers<void>();
    mocks.resolveIconSource.mockResolvedValue([
      {
        kind: "clawhub-release",
        installRecordHash: "saved",
        iconUrl: saved,
        file: missingFile
          ? { ...localSource, path: path.join(iconFixtureDir, "missing.png") }
          : undefined,
      },
      { ...source, verifiedVersion: "1.0.0" },
    ]);
    mocks.readRemoteMediaBuffer.mockImplementationOnce(() => image.promise);
    mocks.fetchMetadata.mockImplementation(async () => {
      started.resolve();
      return Response.json({
        package: {
          name: packageName,
          latestVersion: missingFile ? "1.0.0" : "2.0.0",
          icon: missingFile ? saved : packageUrl,
        },
        owner: { image: publisherUrl },
      });
    });
    const response = request();
    try {
      await started.promise;
      expect(mocks.readRemoteMediaBuffer).toHaveBeenCalledTimes(1);
    } finally {
      image.reject(new Error("saved image timed out"));
    }
    expect((await response).status).toBe(200);
    expectPublicMetadataRequest();
    expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
      saved,
      publisherUrl,
    ]);
  },
);

it("tries a shared legacy release and package icon once before the publisher avatar", async () => {
  const integrity = "a".repeat(64);
  mocks.resolveIconSource.mockResolvedValue([
    {
      ...source,
      legacyRelease: {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity,
        pinned: true,
      },
    },
  ]);
  mocks.fetchMetadata.mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    return url === metadataUrl
      ? Response.json({
          package: { name: packageName, latestVersion: "1.0.0", icon: packageUrl },
          owner: { image: publisherUrl },
        })
      : Response.json({
          package: { name: packageName, family: "bundle-plugin" },
          version: { version: "1.0.0", sha256hash: integrity, icon: packageUrl },
        });
  });
  mocks.readRemoteMediaBuffer.mockImplementation(async ({ url }) => {
    if (url === packageUrl) {
      throw new Error("image timeout");
    }
    return imageResult;
  });
  expect((await request()).status).toBe(200);
  expectPublicVersionAndPublisher();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    packageUrl,
    publisherUrl,
  ]);
});

it("preserves the native package image timeout and reuses its response before considering the avatar", async () => {
  mocks.fetchMetadata.mockImplementation(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 4_500);
    });
    return metadata();
  });
  mocks.readRemoteMediaBuffer.mockImplementation(async ({ url, requestInit }) => {
    if (url !== packageUrl) {
      throw new Error("avatar unavailable");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 4_000);
    });
    requestInit.signal?.throwIfAborted();
    return imageResult;
  });
  const result = await request();
  expect(result.status).toBe(200);
  const etag = result.headers.get("etag");
  expect(etag).toBeTruthy();
  const head = await request("HEAD");
  expect(head.status).toBe(200);
  expect(head.headers.get("etag")).toBe(etag);
  expect((await request("GET", etag)).status).toBe(304);
  expectPublicMetadataRequest();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    packageUrl,
  ]);
}, 14_000);

it("gives the sole eligible image time to load when the package repeats the release URL", async () => {
  const integrity = "a".repeat(64);
  mocks.resolveIconSource.mockResolvedValue([
    {
      ...source,
      legacyRelease: {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity,
        pinned: true,
      },
    },
  ]);
  mocks.fetchMetadata.mockImplementation(async (input) => {
    if ((input instanceof Request ? input.url : String(input)) === metadataUrl) {
      return Response.json({
        package: { name: packageName, latestVersion: "1.0.0", icon: packageUrl },
      });
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 4_000);
    });
    return Response.json({
      package: { name: packageName, family: "bundle-plugin" },
      version: { version: "1.0.0", sha256hash: integrity, icon: packageUrl },
    });
  });
  mocks.readRemoteMediaBuffer.mockImplementation(async ({ requestInit }) => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2_000);
    });
    requestInit.signal.throwIfAborted();
    return imageResult;
  });
  expect((await request()).status).toBe(200);
  expectPublicVersionAndPublisher();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    packageUrl,
  ]);
}, 12_000);

it("reserves time for distinct package and publisher art after a slow exact lookup", async () => {
  const releaseUrl = "https://cdn.example.test/distinct.png";
  const integrity = "a".repeat(64);
  mocks.resolveIconSource.mockResolvedValue([
    {
      ...source,
      legacyRelease: {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity,
        pinned: true,
      },
    },
  ]);
  mocks.fetchMetadata.mockImplementation(async (input) => {
    if ((input instanceof Request ? input.url : String(input)) === metadataUrl) {
      return Response.json({
        package: { name: packageName, latestVersion: "1.0.0", icon: packageUrl },
        owner: { image: publisherUrl },
      });
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 4_000);
    });
    return Response.json({
      package: { name: packageName, family: "bundle-plugin" },
      version: { version: "1.0.0", sha256hash: integrity, icon: releaseUrl },
    });
  });
  const cancelled: string[] = [];
  mocks.readRemoteMediaBuffer.mockImplementation(async ({ url, requestInit }) => {
    if (url === publisherUrl) {
      return imageResult;
    }
    const signal: AbortSignal | undefined = requestInit?.signal;
    if (!signal) {
      throw new Error("No cancellation signal");
    }
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    cancelled.push(url);
    throw signal.reason;
  });
  const response = await request();
  expect(response.status).toBe(200);
  expect(cancelled).toEqual([releaseUrl, packageUrl]);
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    releaseUrl,
    packageUrl,
    publisherUrl,
  ]);
}, 12_000);

it("overlaps publisher metadata with a stalled image after a fast exact lookup", async () => {
  const releaseUrl = "https://cdn.example.test/recovered.png";
  const integrity = "a".repeat(64);
  mocks.resolveIconSource.mockResolvedValue([
    {
      ...source,
      legacyRelease: {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity,
        pinned: true,
      },
    },
  ]);
  const image = Promise.withResolvers<typeof imageResult>();
  const started = Promise.withResolvers<void>();
  mocks.readRemoteMediaBuffer.mockImplementationOnce(() => image.promise);
  mocks.fetchMetadata.mockImplementation(async (input) => {
    if ((input instanceof Request ? input.url : String(input)) !== metadataUrl) {
      return Response.json({
        package: { name: packageName, family: "bundle-plugin" },
        version: { version: "1.0.0", sha256hash: integrity, icon: releaseUrl },
      });
    }
    started.resolve();
    return Response.json({
      package: { name: packageName, latestVersion: "2.0.0", icon: packageUrl },
      owner: { image: publisherUrl },
    });
  });
  const response = request();
  try {
    await started.promise;
    expect(mocks.readRemoteMediaBuffer.mock.calls[0]?.[0].requestInit.signal.aborted).toBe(false);
    expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
      releaseUrl,
    ]);
  } finally {
    image.reject(new Error("release icon unavailable"));
  }
  expect((await response).status).toBe(200);
  expectPublicVersionAndPublisher();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    releaseUrl,
    publisherUrl,
  ]);
});

it("budgets for package artwork discovered after the recovered image starts", async () => {
  const releaseUrl = "https://cdn.example.test/recovered.png";
  const integrity = "a".repeat(64);
  mocks.resolveIconSource.mockResolvedValue([
    {
      ...source,
      legacyRelease: {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity,
        pinned: true,
      },
    },
  ]);
  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  mocks.fetchMetadata.mockImplementation(async (input) => {
    if ((input instanceof Request ? input.url : String(input)) === metadataUrl) {
      await delay(1_500);
      return Response.json({
        package: { name: packageName, latestVersion: "1.0.0", icon: packageUrl },
        owner: { image: publisherUrl },
      });
    }
    await delay(800);
    return Response.json({
      package: { name: packageName, family: "bundle-plugin" },
      version: { version: "1.0.0", sha256hash: integrity, icon: releaseUrl },
    });
  });
  mocks.readRemoteMediaBuffer.mockImplementation(async ({ url, requestInit }) => {
    if (url === releaseUrl) {
      const signal: AbortSignal = requestInit.signal;
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw signal.reason;
    }
    if (url !== packageUrl) {
      throw new Error("publisher unavailable");
    }
    await delay(1_800);
    requestInit.signal.throwIfAborted();
    return imageResult;
  });
  expect((await request()).status).toBe(200);
  expectPublicVersionAndPublisher();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    releaseUrl,
    packageUrl,
  ]);
}, 12_000);

it("starts publisher metadata before a slow pin settles without fetching unverified artwork", async () => {
  const pin = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  mocks.resolveIconSource.mockResolvedValue([
    {
      ...source,
      legacyRelease: {
        baseUrl: source.baseUrl,
        packageName,
        version: "1.0.0",
        integrity: "a".repeat(64),
        pinned: true,
      },
    },
  ]);
  mocks.fetchMetadata.mockImplementation(async (input) => {
    if ((input instanceof Request ? input.url : String(input)) !== metadataUrl) {
      return pin.promise;
    }
    started.resolve();
    return Response.json({
      package: { name: packageName, latestVersion: "1.0.0", icon: packageUrl },
      owner: { image: publisherUrl },
    });
  });
  const image = request();
  try {
    await started.promise;
    expect(mocks.readRemoteMediaBuffer).not.toHaveBeenCalled();
  } finally {
    pin.resolve(new Response("removed", { status: 404 }));
  }
  expect((await image).status).toBe(200);
  expectPublicVersionAndPublisher();
  expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
    publisherUrl,
  ]);
});

it.each(["icon", "details"])(
  "shares a pending history scan when %s starts first",
  async (first) => {
    const digest = "a".repeat(64);
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ id: "calendar", origin: "global", format: "bundle", version: "1.0.0" }],
    });
    const record = snapshot.index.plugins[0];
    if (!record) {
      throw new Error("Missing fixture record");
    }
    const read = () =>
      resolveInstalledPluginPresentation({
        record,
        manifest: snapshot.byPluginId.get("calendar"),
        installRecord: {
          source: "clawhub",
          clawhubUrl: source.baseUrl,
          clawhubPackage: packageName,
          clawhubFamily: "bundle-plugin",
          integrity: digest,
          version: "1.0.0",
        },
        hostedListingAuthoritative: false,
      });
    const legacyRelease = read().legacyRelease;
    if (!legacyRelease) {
      throw new Error("Missing legacy lookup");
    }
    mocks.resolveIconSource.mockResolvedValue([{ ...source, legacyRelease }]);
    const requested = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    mocks.fetchMetadata.mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/versions")) {
        requested.resolve();
        await resume.promise;
        return Response.json({ items: [{ version: "1.0.0" }], nextCursor: null });
      }
      if (url.href === metadataUrl) {
        return Response.json({
          package: {
            name: packageName,
            stats: { versions: 1 },
            latestVersion: "1.0.0",
            icon: packageUrl,
          },
          owner: { image: publisherUrl },
        });
      }
      return Response.json({
        package: { name: packageName, family: "bundle-plugin" },
        version: { version: "1.0.0", sha256hash: digest },
      });
    });
    const initial = first === "icon" ? request() : prepareInstalledClawHubRelease(legacyRelease);
    await requested.promise;
    const other = first === "icon" ? prepareInstalledClawHubRelease(legacyRelease) : request();
    resume.resolve();
    const results = await Promise.all([initial, other]);
    const image = results[first === "icon" ? 0 : 1];
    expect(image).toMatchObject({ status: 200 });
    expect(read().plugin.clawhubRelease).toMatchObject({ packageName, version: "1.0.0" });
    expect(mocks.readRemoteMediaBuffer.mock.calls.map(([params]) => params.url)).toEqual([
      packageUrl,
    ]);
    expect(mocks.fetchMetadata).toHaveBeenCalledTimes(3);
  },
);
