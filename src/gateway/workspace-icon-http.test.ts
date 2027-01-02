import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { registerAgentWorkspaceAccess } from "../agents/workspace-access.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as boundaryFileRead from "../infra/boundary-file-read.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { registerProjectRegistry } from "../projects/project-registry.js";
import { createDeferredCore } from "../shared/deferred.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import {
  createOpenClawTestState,
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { finishFailedGatewayHttpResponse } from "./http-common.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection, type SessionRowProjection } from "./session-row-projection.js";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  authorizeRead: vi.fn(),
}));

vi.mock("./http-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./http-utils.js")>()),
  authorizeControlUiReadRequestOrReply: (...args: unknown[]) => mocks.authorizeRead(...args),
  authorizeControlUiSessionOwnerReadRequestOrReply: (...args: unknown[]) =>
    mocks.authorize(...args),
}));

const {
  handleProjectIconHttpRequest,
  handleWorkspaceIconHttpRequest,
  resolveWorkspaceIcon,
  SVG_ICON_MAX_BYTES,
  WORKSPACE_ICON_MAX_BYTES,
} = await import("./workspace-icon-http.js");

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zb0YAAAAASUVORK5CYII=",
  "base64",
);
const ICO_BYTES = Buffer.from([
  0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
]);
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>');

function expectHeaders(response: Response, headers: Record<string, string | null>) {
  for (const [name, value] of Object.entries(headers)) {
    expect(response.headers.get(name), name).toBe(value);
  }
}

function holdIconRead() {
  const reading = createDeferredCore();
  const release = createDeferredCore();
  const readFile = boundaryFileRead.readFileDescriptorBounded;
  const read = vi
    .spyOn(boundaryFileRead, "readFileDescriptorBounded")
    .mockImplementationOnce(async (...args) => {
      reading.resolve();
      await release.promise;
      return await readFile(...args);
    });
  return { reading: reading.promise, release: release.resolve, restore: () => read.mockRestore() };
}

const roots = useAutoCleanupTempDirTracker(afterEach);

async function makeWorkspace(files: Record<string, Buffer>): Promise<string> {
  const root = await fs.realpath(roots.make("openclaw-ws-icon-"));
  for (const [relative, body] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, body);
  }
  return root;
}

afterEach(() => vi.restoreAllMocks());

describe("resolveWorkspaceIcon", () => {
  const rejected = [
    ["an empty file", "ico", Buffer.alloc(0)],
    ["bytes that are not an image", "ico", Buffer.from("#!/bin/sh\n")],
    ["an SVG carrying a doctype", "svg", '<!DOCTYPE svg><svg xmlns="x"></svg>'],
    ["external SVG", "svg", '<svg xmlns="x"><image href="https://x.test"/></svg>'],
    ["an SVG script", "svg", '<svg xmlns="x"><script>alert(1)</script></svg>'],
    ["oversized SVG", "svg", `<svg xmlns="x">${"1".repeat(SVG_ICON_MAX_BYTES)}</svg>`],
    ["an icon past the size cap", "png", Buffer.alloc(WORKSPACE_ICON_MAX_BYTES + 1, 1)],
  ] as const;

  it.each(rejected)("records no icon for %s", async (_label, extension, body) => {
    const root = await makeWorkspace({
      [`favicon.${extension}`]: typeof body === "string" ? Buffer.from(body) : body,
    });
    expect(await resolveWorkspaceIcon(root)).toBeNull();
  });

  it("does not follow an icon symlink out of the workspace", async () => {
    const outside = await makeWorkspace({ "secret.png": PNG_BYTES });
    const root = await makeWorkspace({});
    await fs.symlink(path.join(outside, "secret.png"), path.join(root, "favicon.png"));
    expect(await resolveWorkspaceIcon(root)).toBeNull();
  });
});

describe("handleWorkspaceIconHttpRequest", () => {
  let origin: string;
  let server: ReturnType<typeof createServer>;
  let state: OpenClawTestState;
  let cfg: OpenClawConfig;
  let projection: SessionRowProjection | undefined;
  const context = bindSessionRowProjection({}, () => projection);

  function seedSession(
    root?: string,
    key = "agent:main:one",
    fields: Partial<InternalSessionEntry> = {},
  ) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      {
        sessionId: key,
        updatedAt: 1,
        ...(root ? { spawnedCwd: root } : { pendingWorktree: { titleSource: "Pending" } }),
        ...fields,
      },
    );
  }

  function publishPluginMetadata() {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
    setGatewayPluginMetadataSnapshot(createPluginMetadataSnapshotFixture(), {
      config: cfg,
      compatibleConfigs: [cfg],
    });
  }

  beforeAll(async () => {
    state = await createOpenClawTestState({ scenario: "minimal" });
    cfg = {
      agents: {
        entries: { main: {} },
        defaults: { workspace: state.workspaceDir },
      },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    publishPluginMetadata();
    seedSession(undefined, "agent:main:fixture");
    projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    server = createServer((req, res) => {
      void handleWorkspaceIconHttpRequest(req, res, {
        ...context,
        auth: { mode: "token", token: "test-token", allowTailscale: false },
      })
        .then((handled) => {
          if (!handled) {
            res.statusCode = 418;
            res.end("unhandled");
          }
        })
        .catch(() => finishFailedGatewayHttpResponse(res));
    });
    origin = await listenLoopback(server);
  });

  afterAll(async () => {
    await closeHttpServer(server);
    projection?.dispose();
    projection = undefined;
    setCurrentPluginMetadataSnapshot(undefined);
    resetPluginRuntimeStateForTest();
    await state?.cleanup();
  });

  let sessionVisible = true;

  beforeEach(() => {
    publishPluginMetadata();
    sessionVisible = true;
    mocks.authorize.mockReset().mockImplementation(() => ({
      authMethod: "token",
      operatorScopes: ["operator.admin", "operator.read"],
      canReadSession: () => sessionVisible,
    }));
  });

  const iconRoute = (sessionKey: string) =>
    `${origin}/__openclaw__/workspace-icon/${encodeURIComponent(sessionKey)}`;
  async function requestIcon(status = 200, key = "agent:main:one") {
    const response = await fetch(iconRoute(key));
    expect(response.status).toBe(status);
    return response;
  }
  async function seedIcon(key = "agent:main:one", fields: Partial<InternalSessionEntry> = {}) {
    const root = await makeWorkspace({ "favicon.png": PNG_BYTES });
    seedSession(root, key, fields);
    return root;
  }
  async function expectBody(response: Response, bytes: Buffer) {
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  }

  it.each([
    {
      name: "weak quoted comma/star HEAD",
      validator: 'W/"client,*,tag"',
      expectedStatus: 200,
    },
    {
      name: "literal backslash before weak match",
      validator: (etag: string) => String.raw`"trailing\", W/` + etag,
      expectedStatus: 304,
    },
  ])("honors $name for workspace image responses", async ({ validator, expectedStatus }) => {
    await seedIcon();

    const first = await fetch(iconRoute("agent:main:one"));
    const etag = first.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    await first.arrayBuffer();

    const response = await fetch(iconRoute("agent:main:one"), {
      method: "HEAD",
      headers: { "If-None-Match": typeof validator === "function" ? validator(etag) : validator },
    });
    expect(response.status).toBe(expectedStatus);
    expectHeaders(response, {
      etag,
      "content-disposition": 'attachment; filename="workspace-icon"',
      "content-length": expectedStatus === 304 ? null : String(PNG_BYTES.byteLength),
    });
    if (expectedStatus === 200) {
      expect(response.headers.get("content-type")).toBe("image/png");
    }
    await expectBody(response, Buffer.alloc(0));
  });

  it("refuses a session the profile cannot see without reading its workspace", async () => {
    await seedIcon();
    sessionVisible = false;
    const read = vi.spyOn(boundaryFileRead, "readFileDescriptorBounded");
    try {
      const response = await requestIcon(403);
      expectHeaders(response, { "cache-control": "no-store" });
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: { message: "session access required", type: "forbidden" },
      });
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    sessionVisible = true;
    await expectBody(await requestIcon(), PNG_BYTES);
  });

  it("briefly caches an authenticated 404 for a workspace with no icon", async () => {
    seedSession(await makeWorkspace({}));
    const response = await requestIcon(404);
    expectHeaders(response, {
      "cache-control": "private, max-age=60",
      vary: "Authorization, Cookie",
    });
  });

  it("serves a cold canonical session through its main alias without chat startup", async () => {
    const root = await makeWorkspace({ "public/favicon.ico": ICO_BYTES });
    seedSession(root, "agent:main:main");
    const response = await requestIcon(200, "main");
    expectHeaders(response, {
      "content-type": "image/x-icon",
      "content-length": String(ICO_BYTES.byteLength),
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "content-disposition": 'attachment; filename="workspace-icon"',
    });
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    await expectBody(response, ICO_BYTES);
  });

  it("rejects a changed workspace during icon preparation", async () => {
    await seedIcon();
    const replacement = await makeWorkspace({ "favicon.svg": SVG_BYTES });
    const held = holdIconRead();
    const pending = fetch(iconRoute("agent:main:one"));
    try {
      await held.reading;
      seedSession(replacement, "agent:main:one", { sessionId: "replacement-session" });
      held.release();
      const response = await pending;
      expect(response.status).toBe(503);
      expectHeaders(response, { etag: null });
      await response.arrayBuffer();
      await expectBody(await requestIcon(), SVG_BYTES);
    } finally {
      held.release();
      await pending;
      held.restore();
    }
  });

  it("never exposes a local decoy for a bound or stopped remote workspace", async () => {
    const root = await seedIcon();
    const release = registerAgentWorkspaceAccess(root, {
      bridge: {
        readFile: async () => {
          throw new Error("unexpected remote icon read");
        },
        writeFile: async () => {
          throw new Error("unexpected write");
        },
        stat: async () => null,
      },
    });
    try {
      for (const stopped of [false, true]) {
        if (stopped) {
          release();
        }
        const response = await requestIcon(404);
        expect(response.headers.get("etag")).toBeNull();
        await response.arrayBuffer();
      }
    } finally {
      release();
    }
  });

  it.each(["missing session", "unavailable projection"])(
    "recovers a %s without caching absence",
    async (kind) => {
      const key = kind === "missing session" ? "agent:main:new-session" : "agent:main:one";
      const ready = projection;
      if (kind === "unavailable projection") {
        await seedIcon(key);
        projection = undefined;
      }
      try {
        const response = await requestIcon(kind === "missing session" ? 404 : 503, key);
        if (kind === "unavailable projection") {
          expectHeaders(response, { "cache-control": "no-store", "retry-after": "1" });
        }
        await response.arrayBuffer();
      } finally {
        projection = ready;
      }
      if (kind === "missing session") {
        await seedIcon(key);
      }
      await expectBody(await requestIcon(200, key), PNG_BYTES);
    },
  );

  it.each(["exec-node", "pending checkout", "repository-owned"])(
    "never reads a local decoy for a %s workspace",
    async (kind) => {
      const key = "agent:main:one";
      let fields: Partial<InternalSessionEntry>;
      if (kind === "repository-owned") {
        const repository = await getSessionRepositoryWorkspaceStore().create({
          agentId: "main",
          sessionKey: key,
          url: "https://example.test/project.git",
          assertCurrent: () => {},
        });
        fields = { repositoryWorkspaceId: repository.workspaceId };
      } else {
        fields =
          kind === "exec-node"
            ? { execNode: "remote-node" }
            : { spawnedCwd: undefined, pendingWorktree: { titleSource: "Pending" } };
      }
      await seedIcon(key, fields);
      const reads = vi.spyOn(boundaryFileRead, "openRootFile");
      const response = await requestIcon(404, key);
      expectHeaders(response, { "cache-control": "no-store" });
      expect(reads).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["/__openclaw__/workspace-icon/", "GET", 404, null],
    ["/__openclaw__/plugin-icon/x", "GET", 418, null],
    ["/__openclaw__/workspace-icon/agent:main:one", "POST", 405, "GET, HEAD"],
  ] as const)("routes %s %s", async (pathname, method, status, allow) => {
    const response = await fetch(`${origin}${pathname}`, { method });
    expect(response.status).toBe(status);
    if (allow) {
      expectHeaders(response, { allow });
    }
  });

  it("never reads a workspace when authorization answers 401", async () => {
    await seedIcon("agent:main:hidden");
    const reads = vi.spyOn(boundaryFileRead, "openRootFile");
    mocks.authorize.mockImplementation(
      async (params: { res: { statusCode: number; end: () => void } }) => {
        params.res.statusCode = 401;
        params.res.end();
        return null;
      },
    );
    await requestIcon(401, "agent:main:hidden");
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("handleProjectIconHttpRequest", () => {
  let operatorScopes: string[];
  let origin: string;
  let server: ReturnType<typeof createServer>;
  let cfg: OpenClawConfig;

  beforeAll(async () => {
    server = createServer((req, res) => {
      void handleProjectIconHttpRequest(req, res, {
        auth: { mode: "token", token: "test-token", allowTailscale: false },
        config: cfg,
      })
        .then((handled) => {
          if (!handled) {
            res.statusCode = 418;
            res.end("unhandled");
          }
        })
        .catch(() => finishFailedGatewayHttpResponse(res));
    });
    origin = await listenLoopback(server);
  });

  afterAll(async () => {
    await closeHttpServer(server);
  });

  beforeEach(() => {
    operatorScopes = ["operator.read"];
    mocks.authorizeRead
      .mockReset()
      .mockImplementation(() => ({ authMethod: "token", operatorScopes }));
  });

  const projectRoute = (projectId: string) =>
    `${origin}/__openclaw__/project-icon/${encodeURIComponent(projectId)}`;

  it("serves a listed project's icon to a read-scoped caller", async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#18a060"/></svg>',
    );
    const root = await makeWorkspace({ "favicon.svg": svg, "favicon.png": PNG_BYTES });
    cfg = { agents: { entries: { main: {} }, defaults: { workspace: root } } };
    const response = await fetch(projectRoute("workspace:main"));
    expect(response.status).toBe(200);
    expectHeaders(response, {
      "content-type": "image/svg+xml",
      "content-disposition": 'attachment; filename="project-icon"',
    });
    expect(Buffer.from(await response.arrayBuffer())).toEqual(svg);
    const raster = await fetch(`${projectRoute("workspace:main")}?raster=1`);
    expect(raster.headers.get("content-type")).toBe("image/png");
    const thumbnail = Buffer.from(await raster.arrayBuffer());
    const { default: photon } = await import("@silvia-odwyer/photon-node");
    const rendered = photon.PhotonImage.new_from_byteslice(thumbnail);
    try {
      expect(rendered.get_width()).toBe(72);
      expect([...rendered.get_raw_pixels().subarray(0, 4)]).toEqual([24, 160, 96, 255]);
    } finally {
      rendered.free();
    }
    expect(raster.headers.get("etag")).not.toBe(response.headers.get("etag"));
    expect(mocks.authorizeRead).toHaveBeenCalledWith(
      expect.objectContaining({ requiredOperatorMethod: "projects.list" }),
    );
  });

  it("skips blank SVG thumbnails without changing the original project icon", async () => {
    const text = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text y="12">A</text></svg>');
    const root = await makeWorkspace({ "favicon.svg": text, "favicon.png": PNG_BYTES });
    cfg = { agents: { defaults: { workspace: root } } };
    const url = projectRoute("workspace:main");
    const raster = await fetch(`${url}?raster=1`);
    expect(Buffer.from(await raster.arrayBuffer())).toEqual(PNG_BYTES);
    expect(Buffer.from(await (await fetch(url)).arrayBuffer())).toEqual(text);
    cfg = { agents: { defaults: { workspace: await makeWorkspace({ "favicon.svg": text }) } } };
    expect((await fetch(`${url}?raster=1`)).status).toBe(404);
  });

  it("hides a private registered project's icon from readers, including after a writer loads it", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const root = await makeWorkspace({ "favicon.png": PNG_BYTES });
      execFileSync("git", ["init", root], { stdio: "ignore" });
      execFileSync(
        "git",
        [
          "-C",
          root,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        ],
        { stdio: "ignore" },
      );
      cfg = { agents: { entries: { main: {} } } };
      const project = await registerProjectRegistry({ path: root });
      const reads = vi.spyOn(boundaryFileRead, "openRootFile");
      const hidden = await fetch(projectRoute(project.id));
      expect(hidden.status).toBe(404);
      expectHeaders(hidden, { "cache-control": "no-store" });
      expect(reads).not.toHaveBeenCalled();

      operatorScopes = ["operator.read", "operator.write"];
      const visible = await fetch(projectRoute(project.id));
      expect(visible.status).toBe(200);
      expect(Buffer.from(await visible.arrayBuffer())).toEqual(PNG_BYTES);

      operatorScopes = ["operator.read"];
      expect((await fetch(projectRoute(project.id))).status).toBe(404);
    });
  });

  it("answers an unknown project without reading files", async () => {
    cfg = { agents: { entries: { main: {} } } };
    const reads = vi.spyOn(boundaryFileRead, "openRootFile");
    const response = await fetch(projectRoute("workspace:missing"));
    expect(response.status).toBe(404);
    expectHeaders(response, { "cache-control": "no-store" });
    expect(reads).not.toHaveBeenCalled();
  });

  it("never reads a project when authorization fails", async () => {
    const root = await makeWorkspace({ "favicon.png": PNG_BYTES });
    cfg = { agents: { entries: { main: {} }, defaults: { workspace: root } } };
    const reads = vi.spyOn(boundaryFileRead, "openRootFile");
    mocks.authorizeRead.mockImplementation(
      async (params: { res: { statusCode: number; end: () => void } }) => {
        params.res.statusCode = 401;
        params.res.end();
        return null;
      },
    );
    expect((await fetch(projectRoute("workspace:main"))).status).toBe(401);
    expect(reads).not.toHaveBeenCalled();
  });
});
