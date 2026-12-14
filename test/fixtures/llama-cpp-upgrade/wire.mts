import { readFileSync } from "node:fs";
import { createServer } from "node:http";

// Independent of the product's preset writer. A slot must select exactly one file.
export function selectedModelPath(preset: string, slot: string) {
  let selected = false;
  let sections = 0;
  const paths: string[] = [];
  for (const raw of readFileSync(preset, "utf8").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      selected = line.slice(1, -1) === slot;
      if (selected) {
        sections++;
      }
    } else if (selected && /^model\s*=/u.test(line)) {
      paths.push(line.slice(line.indexOf("=") + 1).trim());
    }
  }
  return sections === 1 && paths.length === 1 ? paths[0] : undefined;
}

export type WireEvent = {
  method?: string;
  path?: string;
  status: number;
  model?: string;
  input?: string[];
  selectedPath?: string;
  authenticated?: boolean;
};

export function embeddingEndpoint(
  model: string,
  options: { preset: string } | { apiKey: string },
  record: (event: WireEvent) => void,
) {
  return createServer(async (req, res) => {
    const event: WireEvent = { method: req.method, path: req.url, status: 200 };
    let answer: unknown = { status: "ok" };
    try {
      const local = "preset" in options;
      const file = local ? selectedModelPath(options.preset, model) : undefined;
      if (req.method === "POST" && req.url === "/v1/embeddings") {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) {
            throw new Error("Unexpectedly large embedding fixture request");
          }
        }
        const request = JSON.parse(body);
        event.model = request.model;
        event.input = request.input;
        if (local) {
          event.selectedPath = file;
        } else {
          event.authenticated = req.headers.authorization === `Bearer ${options.apiKey}`;
        }
        if (
          request.model !== model ||
          !(local ? file : event.authenticated) ||
          !Array.isArray(request.input)
        ) {
          event.status = 422;
        } else {
          answer = {
            data: request.input.map((_: string, index: number) => ({
              index,
              embedding: local ? [1, 0, 0] : [0, 1, 0],
            })),
          };
        }
      } else if (req.method !== "GET") {
        event.status = 405;
      } else if (local && file && (req.url === "/models" || req.url === "/models?reload=1")) {
        answer = { data: [{ id: model, path: file, status: { value: "unloaded" } }] };
      } else if (local && file && req.url === "/props?model=" + model + "&autoload=false") {
        answer = { model_path: file };
      } else if (
        req.url !== "/health" &&
        !(local && req.url === "/metrics?model=" + model + "&autoload=false")
      ) {
        event.status = 404;
      }
    } catch {
      event.status = 400;
    }
    record(event);
    res.writeHead(event.status, { "content-type": "application/json" });
    res.end(
      JSON.stringify(event.status === 200 ? answer : { error: "unexpected fixture request" }),
    );
  });
}
