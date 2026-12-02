import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  createAvatarConfig,
  expectNotFoundResponse,
  expectStatus,
  REAL_PNG,
  runAvatarRequest,
  trustedProxyRequest,
} from "./control-ui.http.test-support.js";

const testTempDirs = useAutoCleanupTempDirTracker(afterEach);
const tokenAuth = { mode: "token", token: "test-token", allowTailscale: false } as const;
const authenticated = { auth: tokenAuth, headers: { authorization: "Bearer test-token" } };

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

const SANDBOX_CSP =
  "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; sandbox";

it("preserves authenticated avatar HEAD metadata under a base path", async () => {
  const tmp = testTempDirs.make("openclaw-avatar-head-");
  const body = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="3"/></svg>',
    "utf8",
  );
  await fs.writeFile(path.join(tmp, "avatar.svg"), body);
  const params = {
    url: "/openclaw/avatar/main",
    basePath: "/openclaw",
    config: createAvatarConfig(tmp, "avatar.svg"),
    ...authenticated,
  };
  const head = await runAvatarRequest({ ...params, method: "HEAD" });
  expectStatus(head);
  expect(head.headers).toMatchObject({
    "content-type": "image/svg+xml",
    "cache-control": "no-cache",
    "content-security-policy": SANDBOX_CSP,
    "x-content-type-options": "nosniff",
    "content-length": String(body.byteLength),
  });
  expect(head.end).toHaveBeenCalledWith();
  const get = await runAvatarRequest(params);
  expect(get.res.statusCode).toBe(200);
  expect(get.end).toHaveBeenCalledWith(body);
  expect(get.headers).toMatchObject({
    "content-type": "image/svg+xml",
    "cache-control": "no-cache",
    "content-security-policy": SANDBOX_CSP,
    "x-content-type-options": "nosniff",
    "content-disposition": 'attachment; filename="avatar"',
  });
});

it.each([
  ["script element", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
  [
    "external script href",
    '<svg xmlns="http://www.w3.org/2000/svg"><script href="/__openclaw__/assistant-media?source=/w/p.js"/></svg>',
  ],
  ["foreignObject", '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>'],
  ["non-SVG bytes", "<html><script>alert(1)</script></html>"],
])(
  "does not serve an agent-written avatar SVG with %s as an active document",
  async (_name, svg) => {
    const tmp = testTempDirs.make("openclaw-avatar-active-svg-");
    await fs.writeFile(path.join(tmp, "x.svg"), svg);
    await fs.writeFile(path.join(tmp, "IDENTITY.md"), "- Avatar: x.svg\n");
    const response = await runAvatarRequest({
      url: "/avatar/main",
      config: { agents: { entries: { main: { workspace: tmp } } } },
      ...authenticated,
    });
    expectNotFoundResponse(response);
    expect(response.end).not.toHaveBeenCalledWith(Buffer.from(svg));
  },
);

it("keeps the trusted-proxy avatar navigation from loading an agent-written SVG as a document", async () => {
  const tmp = testTempDirs.make("openclaw-avatar-trusted-proxy-");
  const active =
    '<svg xmlns="http://www.w3.org/2000/svg"><script href="/__openclaw__/assistant-media?source=p.js"/></svg>';
  const passive = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>';
  await fs.writeFile(path.join(tmp, "x.svg"), active);
  await fs.writeFile(path.join(tmp, "ok.svg"), passive);
  const ambient = trustedProxyRequest({ "x-openclaw-scopes": "operator.sessions.write" });
  const config = (avatar: string) => createAvatarConfig(tmp, avatar);

  expectNotFoundResponse(
    await runAvatarRequest({ url: "/avatar/main", ...ambient, config: config("x.svg") }),
  );

  const accepted = await runAvatarRequest({
    url: "/avatar/main",
    ...ambient,
    config: config("ok.svg"),
  });
  expectStatus(accepted);
  expect(accepted.headers).toMatchObject({
    "content-type": "image/svg+xml",
    "content-security-policy": SANDBOX_CSP,
    "content-disposition": 'attachment; filename="avatar"',
  });
  expect(accepted.end).toHaveBeenCalledWith(Buffer.from(passive));
});

it("serves raster workspace avatars as sandboxed attachments", async () => {
  const tmp = testTempDirs.make("openclaw-avatar-raster-");
  await fs.writeFile(path.join(tmp, "avatar.png"), REAL_PNG);
  const response = await runAvatarRequest({
    url: "/avatar/main",
    config: createAvatarConfig(tmp, "avatar.png"),
    ...authenticated,
  });
  expectStatus(response);
  expect(response.headers).toMatchObject({
    "content-type": "image/png",
    "content-security-policy": SANDBOX_CSP,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  });
  expect(response.end).toHaveBeenCalledWith(REAL_PNG);
});
