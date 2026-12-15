import { Buffer } from "node:buffer";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { encodePngRgba } from "rastermill";
import { render, views } from "../assets/render.mjs";
import { loadMesh } from "./mesh.mjs";

function shareTags(base) {
  if (base === undefined) return "";
  const url = new URL(base);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/")
  ) {
    throw new Error(
      "Use a public HTTPS directory URL ending in / without credentials, query or fragment",
    );
  }
  return `<meta property="og:title" content="3D model preview">
    <meta property="og:type" content="website">
    <meta property="og:image" content="${new URL("preview.png", url).href.replaceAll("&", "&amp;")}">`;
}

function serve(files, port) {
  const server = createServer((request, response) => {
    const path = request.url.split("?", 1)[0];
    const entry = files.get(path === "/" ? "index.html" : path.slice(1));
    if (!entry || !["GET", "HEAD"].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, {
        "Content-Type": entry.type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'",
        "Referrer-Policy": "no-referrer",
      })
      .end(entry.data);
  });
  server.listen(port, "127.0.0.1", () =>
    console.log(`Listening on 127.0.0.1:${server.address().port}`),
  );
}

const {
  values,
  positionals: [input, output, extra],
} = parseArgs({
  allowPositionals: true,
  options: { serve: { type: "boolean" }, "public-base": { type: "string" } },
});
if (!input || !output || extra) {
  throw new Error(
    "Usage: node preview.mjs MODEL NEW_DIRECTORY [--serve] [--public-base HTTPS_DIRECTORY]",
  );
}
const port = Number(process.env.PORT);
if (values.serve && (!Number.isInteger(port) || port < 1 || port > 65535)) {
  throw new Error("Set PORT to the port allocated by the portal tool");
}
const tags = shareTags(values["public-base"]);
const { positions, metadata } = await loadMesh(input);
const files = new Map();
for (const [name, type] of Object.entries({
  "index.html": "text/html; charset=utf-8",
  "viewer.css": "text/css",
  "viewer.mjs": "text/javascript",
  "render.mjs": "text/javascript",
})) {
  const source = await readFile(new URL(`../assets/${name}`, import.meta.url), "utf8");
  files.set(name, { type, data: source.replace("<!-- share -->", () => tags) });
}
files.set("mesh.bin", { type: "application/octet-stream", data: Buffer.from(positions.buffer) });
files.set("metadata.json", { type: "application/json", data: JSON.stringify(metadata) });
const background = [243, 247, 251, 255];
for (const [name, angles] of Object.entries(views)) {
  const pixels = render(positions, 1200, 900, angles);
  for (let i = 0; i < pixels.length; i += 4) {
    if (!pixels[i + 3]) pixels.set(background, i);
  }
  files.set(`${name}.png`, {
    type: "image/png",
    data: encodePngRgba(new Uint8Array(pixels.buffer), 1200, 900),
  });
}
await mkdir(output, { mode: 0o700 });
for (const [name, file] of files) {
  await writeFile(join(output, name), file.data, { flag: "wx" });
}
console.log(JSON.stringify(metadata));
if (values.serve) serve(files, port);
