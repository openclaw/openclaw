import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
const directory = path.resolve(process.argv[2]);
const files = new Set([
  "routing.html",
  "merlin-review.html",
  "petrel-review.html",
  "kestrel-review.html",
]);
const server = http.createServer(async (req, res) => {
  const name = new URL(req.url, "http://127.0.0.1").pathname.slice(1);
  if (req.method !== "GET" || !files.has(name)) {
    res.writeHead(404).end();
    return;
  }
  try {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(await fs.readFile(path.join(directory, name)));
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(28461, "127.0.0.1");
for (const signal of ["SIGTERM", "SIGINT"])
  process.once(signal, () => server.close(() => process.exit(0)));
