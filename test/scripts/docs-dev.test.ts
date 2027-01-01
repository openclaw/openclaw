import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createStaticDirectoryServer } from "../../scripts/lib/static-directory-server.mjs";
import { files } from "./docs-fixture.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();
const wrapper = path.resolve("scripts/docs-dev.mjs");
const run = (...args: string[]) =>
  spawnSync(process.execPath, [wrapper, ...args], { encoding: "utf8" });
function makeSite(installed = false) {
  const site = createTempDir("openclaw-docs-site-");
  const { write } = files(site);
  write("package.json", JSON.stringify({ scripts: { "docs:build:preview": "node preview.cjs" } }));
  if (installed) {
    fs.mkdirSync(path.join(site, "node_modules"));
    write(
      "preview.cjs",
      `require("node:fs").writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));`,
    );
  }
  return site;
}

it.each([{ prefix: [] }, { prefix: ["--"] }])(
  "hands source edits and page selection to the publisher with prefix %j",
  ({ prefix }) => {
    const site = makeSite(true);
    const before = fs.readFileSync("docs/docs.json");
    const pages = ["--page", "gateway/configuration", "--page", "index"];
    const result = run(...prefix, "--site-repo", site, "--build-only", ...pages);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(site, "args.json"), "utf8"))).toEqual([
      "--source-root",
      process.cwd(),
      "--output-dir",
      path.join(process.cwd(), ".cache", "docs-preview"),
      ...pages,
    ]);
    expect(fs.readFileSync("docs/docs.json")).toEqual(before);
  },
);

it("explains missing site dependencies and rejects invalid ports before building", () => {
  const missing = run("--site-repo", makeSite(), "--build-only");
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).toContain("Run npm ci");
  const invalid = run("--port", "0");
  expect(invalid.status).not.toBe(0);
  expect(invalid.stderr).toContain("--port must be an integer");
});

it("serves the publisher's routes and assets over loopback", async () => {
  const site = createTempDir("openclaw-docs-output-");
  const { write } = files(site);
  write("index.html", "<p>Home</p>");
  write("a page/index.html", "<p>Published page</p>");
  write("other/index.htm", "<p>Other page</p>");
  write("assets/site.mjs", "export default 1;");
  write("assets/guide.pdf", "%PDF-1.7");
  const media = { "intro.mp4": "video/mp4", "clip.webm": "video/webm", "diagram.bmp": "image/bmp" };
  for (const file of Object.keys(media)) {
    write(`assets/${file}`, "asset");
  }
  write("assets/Guide & Notes.txt", "notes");
  if (process.platform !== "win32") {
    write("linked/content", "<p>Linked page</p>");
    fs.symlinkSync("content", path.join(site, "linked", "index.html"));
  }
  const server = await createStaticDirectoryServer(site);
  const accessLog = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP listener");
    }
    const base = `http://127.0.0.1:${address.port}`;
    expect(await (await fetch(`${base}/`)).text()).toBe("<p>Home</p>");
    const route = await fetch(`${base}/a%20page?view=local`, { redirect: "manual" });
    expect(route.status).toBe(301);
    expect(route.headers.get("Location")).toBe("/a%20page/?view=local");
    const rendered = await fetch(`${base}/a%20page?view=local`);
    expect(rendered.url).toBe(`${base}/a%20page/?view=local`);
    expect(rendered.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await rendered.text()).toBe("<p>Published page</p>");
    const encoded = await fetch(`${base}/a%20page%2F?view=local`, { redirect: "manual" });
    expect(encoded.status).toBe(301);
    expect(encoded.headers.get("Location")).toBe("/a%20page%2F/?view=local");
    expect(await (await fetch(`${base}/other/`)).text()).toBe("<p>Other page</p>");
    const listing = await fetch(`${base}/assets/`);
    expect(listing.status).toBe(200);
    expect(await listing.text()).toContain('href="Guide%20%26%20Notes.txt">Guide &amp; Notes.txt');
    expect(await (await fetch(`${base}//a%20page/`)).text()).toBe("<p>Published page</p>");
    expect((await fetch(`${base}/assets/guide.pdf`)).headers.get("content-type")).toBe(
      "application/pdf",
    );
    for (const [file, type] of Object.entries(media)) {
      const response = await fetch(`${base}/assets/${file}`, { method: "HEAD" });
      expect(response.headers.get("content-type")).toBe(type);
    }
    const asset = await fetch(`${base}/assets/site.mjs`, { method: "HEAD" });
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toMatch(/javascript/);
    expect(Number(asset.headers.get("content-length"))).toBe("export default 1;".length);
    expect(await asset.text()).toBe("");
    const modified = fs.statSync(path.join(site, "assets/site.mjs")).mtime.toUTCString();
    expect(asset.headers.get("last-modified")).toBe(modified);
    const headers = { "If-Modified-Since": modified };
    const cached = await fetch(`${base}/assets/site.mjs`, { headers });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
    const invalidDate = await fetch(`${base}/assets/site.mjs`, {
      headers: { "If-Modified-Since": "2099" },
    });
    expect(invalidDate.status).toBe(200);
    expect(await invalidDate.text()).toBe("export default 1;");
    expect(
      (
        await fetch(`${base}/assets/site.mjs`, {
          headers: { ...headers, "If-None-Match": '"old"' },
        })
      ).status,
    ).toBe(200);
    if (process.platform !== "win32") {
      const linked = await fetch(`${base}/linked/`);
      expect(linked.headers.get("content-type")).toMatch(/^text\/html/);
      expect(await linked.text()).toBe("<p>Linked page</p>");
    }
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      write("unreadable.txt", "private fixture");
      const unreadable = path.join(site, "unreadable.txt");
      fs.chmodSync(unreadable, 0);
      try {
        for (const method of ["GET", "HEAD"]) {
          const unavailable = await fetch(`${base}/unreadable.txt`, { method, headers });
          expect(unavailable.status).toBe(404);
          expect(await unavailable.text()).toBe("");
        }
      } finally {
        fs.chmodSync(unreadable, 0o600);
      }
    }
    expect((await fetch(`${base}/missing`)).status).toBe(404);
    expect((await fetch(`${base}/%FF`)).status).toBe(400);
    expect((await fetch(`${base}/%00`)).status).toBe(400);
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(405);
    expect(accessLog).toHaveBeenCalledWith("%s %d", '"GET /missing HTTP/1.1"', 404);
    expect(accessLog).toHaveBeenCalledWith("%s %d", '"HEAD /assets/site.mjs HTTP/1.1"', 200);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    accessLog.mockRestore();
  }
});
