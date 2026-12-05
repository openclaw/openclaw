// A process fixture, not llama.cpp inference. Native OpenClaw owns startup, health and release.
import { appendFileSync } from "node:fs";
import http from "node:http";

const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
http
  .createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method !== "POST") {
      res.end(JSON.stringify({ status: "ok", models: [], data: [] }));
      return;
    }
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    const { model, input } = JSON.parse(body);
    appendFileSync(process.argv[2], JSON.stringify({ path: req.url, model, input }) + "\n");
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  })
  .listen(port, "127.0.0.1");
