import { readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { ensureDeviceToken } from "../infra/device-pairing-tokens.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { mergeCanonicalUserProfiles } from "../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createPwaIconStore } from "./pwa-icon-store.js";
import { AUTH_TOKEN, createTestGatewayServer } from "./server-http.test-harness.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
const tempDirs = useAutoCleanupTempDirTracker(afterAll);
const state = tempDirs.make("pwa-install-");
const controlUiRoot = {
  kind: "resolved" as const,
  path: fileURLToPath(new URL("../../ui/public", import.meta.url)),
};
beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
});
afterAll(() => {
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

it("publishes only a writer's flattened raster and a deployment-scoped install manifest", async () => {
  const auth = {
    mode: "trusted-proxy" as const,
    allowTailscale: false,
    trustedProxy: { userHeader: "x-forwarded-user", allowLoopback: true },
  };
  const cfg = {
    gateway: { auth, trustedProxies: ["127.0.0.1"], controlUi: { allowedOrigins: ["*"] } },
  };
  const installer = ensureProfileForEmail("installer@example.test");
  const alternate = ensureProfileForEmail("another@example.test");
  const basePath = "/gateway";
  const server = createTestGatewayServer({
    resolvedAuth: auth,
    overrides: {
      getRuntimeConfig: () => cfg,
      controlUiEnabled: true,
      controlUiBasePath: basePath,
      controlUiRoot,
    },
  });
  const origin = await listenLoopback(server);
  const upload = origin + basePath + "/pwa-icon";
  const marker = "must not retain arbitrary source payload";
  const png = createSolidPngBuffer(1024, 1024, { r: 48, g: 35, b: 132 });
  const body = Uint8Array.from(Buffer.concat([png, Buffer.from(marker)]));
  const headers = {
    Origin: origin,
    "x-openclaw-install-device": "a".repeat(64),
    "x-openclaw-install-profile": installer.id,
    "Content-Type": "image/png",
    "x-openclaw-scopes": "operator.write",
    "x-forwarded-user": "installer@example.test",
    "x-forwarded-for": "198.51.100.24",
    "x-forwarded-proto": "http",
    "sec-fetch-site": "same-origin",
  };
  const post = (extra: Record<string, string>, input = body) =>
    fetch(upload, { method: "POST", body: input, headers: { ...headers, ...extra } });
  const reset = (extra: Record<string, string> = {}) =>
    fetch(upload, { method: "DELETE", headers: { ...headers, ...extra } });
  try {
    for (const scope of [undefined, "profile"]) {
      const target: Record<string, string> = scope ? { "x-openclaw-install-reset": scope } : {};
      expect((await reset({ ...target, "x-openclaw-install-profile": alternate.id })).status).toBe(
        409,
      );
      expect((await reset({ ...target, "x-forwarded-user": "" })).status).toBe(401);
      expect((await reset({ ...target, "x-openclaw-scopes": "operator.read" })).status).toBe(403);
      expect((await reset({ ...target, Origin: "https://other.example.test" })).status).toBe(403);
      expect((await reset({ ...target, "x-openclaw-install-device": "" })).status).toBe(400);
    }
    for (const slot of ["", "abc", "F".repeat(64), "../elsewhere"]) {
      expect((await post({ "x-openclaw-install-device": slot })).status).toBe(400);
      expect((await reset({ "x-openclaw-install-device": slot })).status).toBe(400);
    }
    expect((await post({ Origin: "https://other.example.test" })).status).toBe(403);
    expect((await post({ Origin: "" })).status).toBe(403);
    expect((await post({ "x-openclaw-scopes": "operator.read" })).status).toBe(403);
    expect((await post({ "x-forwarded-user": "" })).status).toBe(401);
    const wrongType = await post({ "Content-Type": "image/svg+xml" });
    expect(wrongType.status, await wrongType.text()).toBe(415);
    expect((await post({}, new Uint8Array([1, 2, 3]))).status).toBe(400);
    expect((await post({}, new Uint8Array(5 * 1024 * 1024 + 1))).status).toBe(413);
    for (const invalid of [
      createSolidPngBuffer(512, 512, { r: 0, g: 0, b: 0 }),
      createSolidPngBuffer(1024, 1024, { r: 0, g: 0, b: 0, a: 254 }),
    ]) {
      expect((await post({}, Uint8Array.from(invalid))).status).toBe(400);
    }
    const created = await post({});
    const receipt = await created.text();
    expect(created.status, receipt).toBe(200);
    const { iconUrl, manifestUrl } = JSON.parse(receipt);
    expect(iconUrl).toMatch(/^\/gateway\/pwa-icon\/[0-9a-f]{64}\/icon\.png$/u);
    const installUrl = new URL("install", origin + manifestUrl);
    const page = await fetch(installUrl);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("cache-control")).toContain("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).not.toMatch(/<script|https?:\/\//iu);
    expect(html).toContain(
      '<link rel="manifest" href="./manifest.webmanifest" crossorigin="use-credentials">',
    );
    expect(html).toContain('rel="icon" type="image/png" sizes="1024x1024" href="./icon.png"');
    expect(html).toContain("File → Add to Dock");
    expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="./apple-touch-icon.png"');
    expect(new URL("../../", installUrl).pathname).toBe("/gateway/");
    const head = await fetch(installUrl, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
    expect(await head.text()).toBe("");
    expect((await fetch(installUrl, { method: "POST" })).status).toBe(405);
    const icon = await fetch(origin + iconUrl);
    expect(icon.headers.get("content-type")).toBe("image/png");
    const bytes = Buffer.from(await icon.arrayBuffer());
    expect(bytes.readUInt32BE(16)).toBe(1024);
    expect(bytes.readUInt32BE(20)).toBe(1024);
    expect(bytes.includes(marker)).toBe(false);
    const manifest = await fetch(origin + manifestUrl);
    expect(manifest.headers.get("content-type")).toBe("application/manifest+json");
    const content = await manifest.json();
    expect(content).toMatchObject({
      name: "OpenClaw Control",
      id: "/gateway/",
      start_url: "/gateway/",
      scope: "/gateway/",
      icons: [
        { src: "./icon.png", sizes: "1024x1024", type: "image/png", purpose: "maskable" },
        { src: "./icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "./icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      ],
    });
    expect(new URL(content.icons[0].src, manifest.url).pathname).toBe(iconUrl);
    expect((await fetch(origin + iconUrl, { method: "HEAD" })).headers.get("content-length")).toBe(
      String(bytes.length),
    );
    expect((await fetch(upload + "/missing/manifest.webmanifest")).status).toBe(404);
    expect((await fetch(upload + "/" + "0".repeat(64) + "/icon.png")).status).toBe(404);
    for (const [file, size] of [
      ["icon-512.png", 512],
      ["icon-192.png", 192],
      ["apple-touch-icon.png", 180],
    ] as const) {
      const variant = await fetch(new URL(file, manifest.url));
      const image = Buffer.from(await variant.arrayBuffer());
      expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([size, size]);
    }
    const second = await post({ "x-openclaw-install-device": "b".repeat(64) });
    expect(second.status).toBe(200);
    const otherDevice = await second.json();
    expect(otherDevice.iconUrl).not.toBe(iconUrl);
    expect((await fetch(origin + iconUrl)).status).toBe(200);
    const replaced = await post(
      {},
      Uint8Array.from(createSolidPngBuffer(1024, 1024, { r: 0, g: 0, b: 0 })),
    );
    expect(replaced.status).toBe(200);
    const replacement = await replaced.json();
    expect(replacement.iconUrl).not.toBe(iconUrl);
    expect((await fetch(origin + iconUrl)).status).toBe(404);
    expect((await fetch(installUrl)).status).toBe(404);
    const directory = path.join(state, "pwa-icons");
    expect(await readdir(directory)).toHaveLength(8);
    const alternateHeaders = {
      "x-forwarded-user": "another@example.test",
      "x-openclaw-install-profile": alternate.id,
    };
    const secondPerson = await post(alternateHeaders);
    expect(secondPerson.status).toBe(200);
    const alternateIcon = (await secondPerson.json()).iconUrl;
    expect(alternateIcon).not.toBe(iconUrl);
    expect(await readdir(directory)).toHaveLength(12);
    const durable = createPwaIconStore(state);
    const token = replacement.iconUrl.split("/").at(-2);
    expect(await durable.read(token, 1024)).toEqual(
      Buffer.from(await (await fetch(origin + replacement.iconUrl)).arrayBuffer()),
    );
    const colleague = ensureProfileForEmail("colleague@example.test");
    expect(
      (
        await reset({
          "x-forwarded-user": "colleague@example.test",
          "x-openclaw-install-profile": colleague.id,
        })
      ).status,
    ).toBe(204);
    expect((await fetch(origin + replacement.iconUrl)).status).toBe(200);
    expect((await reset()).status).toBe(204);
    expect((await reset()).status).toBe(204);
    const expectRevoked = async (url: string) => {
      for (const file of [
        "icon.png",
        "icon-512.png",
        "icon-192.png",
        "apple-touch-icon.png",
        "manifest.webmanifest",
        "install",
      ]) {
        expect((await fetch(new URL(file, origin + url))).status).toBe(404);
      }
    };
    await expectRevoked(replacement.iconUrl);
    expect((await fetch(origin + otherDevice.iconUrl)).status).toBe(200);
    expect(await readdir(directory)).toHaveLength(8);
    expect(await createPwaIconStore(state).has(token)).toBe(false);

    const restored = await post({});
    expect(restored.status).toBe(200);
    const restoredIcon = (await restored.json()).iconUrl;
    const freshDevice = { "x-openclaw-install-device": "c".repeat(64) };
    const revoke = { ...freshDevice, "x-openclaw-install-reset": "profile" };
    expect((await reset(freshDevice)).status).toBe(204);
    expect((await fetch(origin + restoredIcon)).status).toBe(200);
    expect((await fetch(origin + otherDevice.iconUrl)).status).toBe(200);
    expect((await reset(revoke)).status).toBe(204);
    await expectRevoked(restoredIcon);
    await expectRevoked(otherDevice.iconUrl);
    expect((await reset(revoke)).status).toBe(204);
    expect(await readdir(directory)).toHaveLength(4);
    expect((await reset({ ...alternateHeaders, "x-openclaw-install-reset": "all" })).status).toBe(
      400,
    );
    expect((await fetch(origin + alternateIcon)).status).toBe(200);
    const reopened = createPwaIconStore(state);
    for (const url of [restoredIcon, otherDevice.iconUrl]) {
      expect(await reopened.has(url.split("/").at(-2))).toBe(false);
    }
    expect(await reopened.has(alternateIcon.split("/").at(-2))).toBe(true);
    const sourceLinks: string[] = [];
    for (const device of ["a", "b"]) {
      const saved = await post({ "x-openclaw-install-device": device.repeat(64) });
      expect(saved.status).toBe(200);
      const link = (await saved.json()).iconUrl;
      expect((await fetch(origin + link)).status).toBe(200);
      sourceLinks.push(link);
    }
    await mergeCanonicalUserProfiles(installer.id, alternate.id);
    for (const link of sourceLinks) {
      await expectRevoked(link);
    }
    expect((await fetch(origin + alternateIcon)).status).toBe(200);
    const afterMerge = createPwaIconStore(state);
    for (const link of sourceLinks) {
      expect(await afterMerge.has(link.split("/").at(-2)!)).toBe(false);
    }
    expect(await afterMerge.has(alternateIcon.split("/").at(-2))).toBe(true);
    const stale = await afterMerge.set(installer.id, "a".repeat(64), {
      1024: bytes,
      512: bytes,
      192: bytes,
      180: bytes,
    });
    expect(stale.status).toBe("retired");
    expect(await readdir(directory)).toHaveLength(4);
    expect((await reset(alternateHeaders)).status).toBe(204);
    await expectRevoked(alternateIcon);
  } finally {
    await closeHttpServer(server);
  }
});

it("serves a complete install manifest for an index-only UI root and requires a writer to publish", async () => {
  const png = Uint8Array.from(createSolidPngBuffer(1024, 1024, { r: 7, g: 8, b: 9 }));
  const customRoot = tempDirs.make("pwa-index-only-");
  await writeFile(path.join(customRoot, "index.html"), "<!doctype html><title>Control UI</title>");
  for (const auth of [AUTH_TOKEN, { mode: "none", allowTailscale: false } as const]) {
    const server = createTestGatewayServer({
      resolvedAuth: auth,
      overrides: {
        controlUiEnabled: true,
        controlUiBasePath: "",
        controlUiRoot: { kind: "resolved", path: customRoot },
        getRuntimeConfig: () => ({ gateway: { auth } }),
      },
    });
    const origin = await listenLoopback(server);
    const mutate = (method: "POST" | "DELETE", token?: string) =>
      fetch(origin + "/pwa-icon", {
        method,
        body: method === "POST" ? png : undefined,
        headers: {
          Origin: origin,
          "sec-fetch-site": "same-origin",
          "Content-Type": "image/png",
          "x-openclaw-install-device": "c".repeat(64),
          "x-openclaw-install-profile": GATEWAY_OWNER_PROFILE_ID,
          "x-openclaw-scopes": "operator.admin",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      });
    try {
      for (const method of ["POST", "DELETE"] as const) {
        expect([401, 403]).toContain((await mutate(method)).status);
      }
      if (auth.mode === "none") {
        continue;
      }
      const upload = await mutate("POST", AUTH_TOKEN.token);
      expect(upload.status, await upload.clone().text()).toBe(200);
      const { iconUrl, manifestUrl } = await upload.json();
      const manifest = await fetch(origin + manifestUrl);
      expect(manifest.status).toBe(200);
      expect(await manifest.json()).toMatchObject({
        name: "OpenClaw Control",
        short_name: "OpenClaw",
        display: "standalone",
        id: "/",
        start_url: "/",
        scope: "/",
        icons: [
          { src: "./icon.png", sizes: "1024x1024", purpose: "maskable" },
          { src: "./icon-512.png", sizes: "512x512", purpose: "any" },
          { src: "./icon-192.png", sizes: "192x192", purpose: "any" },
        ],
      });
      expect(iconUrl).toMatch(/^\/pwa-icon\//u);
      for (const scope of ["operator.read", "operator.write"]) {
        const identity = { deviceId: "pwa-" + scope, role: "operator", scopes: [scope] };
        const pair = await requestDevicePairing({
          ...identity,
          publicKey: "fixture-key-" + scope,
          clientId: "openclaw-control-ui",
          clientMode: "webchat",
        });
        await approveDevicePairing(pair.request.requestId, { callerScopes: [scope] });
        const bearer = await ensureDeviceToken({
          ...identity,
          issuer: {
            kind: "shared-gateway-auth",
            generation: resolveSharedGatewaySessionGeneration(auth, [])!,
          },
        });
        expect(bearer).not.toBeNull();
        const response = await mutate("DELETE", bearer!.token);
        expect(response.status, await response.text()).toBe(scope === "operator.write" ? 204 : 403);
      }
      expect((await fetch(origin + iconUrl)).status).toBe(404);
    } finally {
      await closeHttpServer(server);
    }
  }
});

it("recovers committed slot artwork after an interrupted replacement", async () => {
  const dir = tempDirs.make("pwa-slot-recovery-");
  const device = "a".repeat(64);
  const artwork = Buffer.from("first raster fixture");
  const rasters = { 1024: artwork, 512: artwork, 192: artwork, 180: artwork };
  const store = createPwaIconStore(dir);
  expect((await store.set("fixture-profile", device, null, "profile")).status).toBe("ok");
  const { db } = openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: dir } });
  expect(tableExists(db, "pwa_icon_slots")).toBe(false);
  const first = await store.set("fixture-profile", device, rasters);
  if (first.status !== "ok" || !first.token) {
    throw new Error("Missing initial icon");
  }
  const rows = () => db.prepare("SELECT token FROM pwa_icon_slots").all();
  expect(rows()).toEqual([{ token: first.token }]);
  db.exec(`CREATE TRIGGER interrupt_icon AFTER UPDATE ON pwa_icon_slots
    BEGIN SELECT RAISE(ABORT, 'simulated slot transaction interruption'); END`);
  await expect(store.set("fixture-profile", device, rasters)).rejects.toThrow(
    "simulated slot transaction interruption",
  );
  expect(rows()).toEqual([{ token: first.token }]);
  const reopened = createPwaIconStore(dir);
  expect(await reopened.read(first.token, 1024)).toEqual(artwork);
  expect((await readdir(path.join(dir, "pwa-icons"))).toSorted()).toEqual(
    [1024, 180, 192, 512].map((size) => `${first.token}.${size}.png`),
  );
  db.exec("DROP TRIGGER interrupt_icon");
  expect((await reopened.set("fixture-profile", device, null)).status).toBe("ok");
  expect(rows()).toEqual([]);
  expect(await createPwaIconStore(dir).has(first.token)).toBe(false);
});

it("retires only slots missing artwork on recovery, including a database-only restore", async () => {
  const dir = tempDirs.make("pwa-slot-restore-");
  const directory = path.join(dir, "pwa-icons");
  const store = createPwaIconStore(dir);
  const png = Buffer.from("opaque fixture");
  const publish = async (device: string) => {
    const saved = await store.set("fixture-profile", device.repeat(64), {
      1024: png,
      512: png,
      192: png,
      180: png,
    });
    if (saved.status !== "ok" || !saved.token) {
      throw new Error("Missing fixture icon");
    }
    return saved.token;
  };
  const partial = await publish("a");
  const complete = await publish("b");
  await unlink(path.join(directory, `${partial}.180.png`));
  const recovered = createPwaIconStore(dir);
  expect(await recovered.has(partial)).toBe(false);
  expect(await recovered.read(partial, 1024)).toBeUndefined();
  expect(await recovered.read(complete, 1024)).toEqual(png);
  const { db } = openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: dir } });
  const rows = () => db.prepare("SELECT token FROM pwa_icon_slots").all();
  expect(rows()).toEqual([{ token: complete }]);

  await rename(directory, path.join(dir, "saved-icons"));
  await writeFile(directory, "not a directory");
  const restored = createPwaIconStore(dir);
  await expect(restored.has(complete)).rejects.toMatchObject({ code: "ENOTDIR" });
  expect(rows()).toEqual([{ token: complete }]);
  await unlink(directory);
  expect(await restored.has(complete)).toBe(false);
  expect(rows()).toEqual([]);
});

it("bounds new slots without preventing replacement or reset at quota", async () => {
  const dir = tempDirs.make("pwa-quota-");
  const store = createPwaIconStore(dir);
  const png = Buffer.from("opaque fixture");
  const rasters = { 1024: png, 512: png, 192: png, 180: png };
  const slot = (i: number) => i.toString(16).padStart(64, "0");
  for (let p = 0; p < 16; ++p) {
    for (let d = 0; d < 8; ++d) {
      expect((await store.set(String(p), slot(d), rasters)).status).toBe("ok");
    }
    expect((await store.set(String(p), slot(8), rasters)).status).toBe("full");
  }
  expect((await store.set("new-profile", slot(0), rasters)).status).toBe("full");
  expect((await store.set("0", slot(0), rasters)).status).toBe("ok");
  expect((await store.set("0", slot(0), null)).status).toBe("ok");
  expect((await store.set("new-profile", slot(0), rasters)).status).toBe("ok");
  expect((await store.set("1", slot(8), null, "profile")).status).toBe("ok");
  for (let d = 8; d < 16; ++d) {
    expect((await store.set("1", slot(d), rasters)).status).toBe("ok");
  }
  expect((await store.set("new-profile", slot(1), rasters)).status).toBe("full");
});
