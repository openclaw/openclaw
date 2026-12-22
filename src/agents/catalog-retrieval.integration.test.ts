import { createServer } from "node:http";
import { json as readJson } from "node:stream/consumers";
import { expect, it } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "../../test/helpers/gateway-integration-fixtures.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createInstalledSkillTools } from "./tools/installed-skill-tools.js";

it.each([
  ["labbox/bge-m3", "bge-m3"],
  ["labbox/labbox/org/embed", "org/embed"],
])(
  "routes %s to the configured embedding endpoint and reuses only the documents",
  async (model, wireModel) => {
    const requests: unknown[] = [];
    const server = createServer((req, res) => {
      void readJson(req).then(
        (body) => {
          requests.push({ method: req.method, url: req.url, body });
          respondJson(res, { data: [{ index: 0, embedding: [1, 0] }] });
        },
        () => respondJson(res, {}, 400),
      );
    });
    const origin = await listenLoopback(server);
    try {
      const labbox = {
        api: "openai-completions" as const,
        baseUrl: `${origin}/v1`,
        apiKey: "fixture-key",
        models: [],
      };
      const config: OpenClawConfig = {
        models: { providers: { labbox } },
        agents: {
          defaults: {
            experimental: {
              retrievalModel: { enabled: true, mode: "embedding", model, timeoutMs: 10000 },
            },
          },
        },
      };
      const [search] = createInstalledSkillTools(
        [
          {
            name: "archive",
            description: "Memory recall",
            location: "/private/archive/SKILL.md",
            source: { filePath: "/private/archive/SKILL.md", readContent: "PRIVATE_SKILL_BODY" },
          },
        ],
        { config, agentId: "alice" },
      );
      const lookup = async (query: string) => (await search!.execute("q", { query })).details;
      const hit = { skills: [{ name: "archive" }] };
      expect(await lookup("memory recall")).toMatchObject(hit);
      expect(requests).toHaveLength(0);
      const cold = await lookup("记忆召回");
      const request = (text: string, url = "/v1/embeddings") => ({
        method: "POST",
        url,
        body: { model: wireModel, input: [text] },
      });
      expect({ requests, cold }).toMatchObject({
        requests: [request("记忆召回"), request("archive Memory recall")],
        cold: hit,
      });
      expect(await lookup("记忆召回")).toMatchObject(hit);
      expect(requests).toEqual([
        request("记忆召回"),
        request("archive Memory recall"),
        request("记忆召回"),
      ]);
      labbox.baseUrl = `${origin}/other/v1`;
      expect(await lookup("记忆召回")).toMatchObject(hit);
      expect(requests.slice(3)).toEqual([
        request("记忆召回", "/other/v1/embeddings"),
        request("archive Memory recall", "/other/v1/embeddings"),
      ]);
    } finally {
      await closeHttpServer(server);
    }
  },
);
