import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import type { InstalledSkill } from "../installed-skill-catalog.js";
import { createInstalledSkillTools } from "./installed-skill-tools.js";

afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.platform === "win32")(
  "uses the opt-in Unix ranker only on a lexical miss and exposes only eligible metadata",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "openclaw-rank-"));
    const socketPath = join(root, "rank.sock");
    const skills = [
      { name: "ceilometer", description: "Measure cloud altitude" },
      { name: "metronome", description: "Keep musical time" },
    ].map(({ name, description }): InstalledSkill => {
      const location = `/synthetic/skills/${name}/SKILL.md`;
      return {
        name,
        description,
        location,
        source: { filePath: location, readContent: "Synthetic instruction text" },
      };
    });
    const requests: unknown[] = [];
    let response: unknown = { version: 1, ids: ["0", "1"] };
    let status = 200;
    const server = createServer((req, res) => {
      req.setEncoding("utf8");
      let body = "";
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body: JSON.parse(body) });
        res.writeHead(status).end(JSON.stringify(response));
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      const tools = createInstalledSkillTools(skills);
      finalizeAgentToolAvailability(tools);
      const search = (query: string) => tools[0]!.execute("search", { query, limit: 1 });
      const query = "height of stratus";
      vi.stubEnv("OPENCLAW_SEMANTIC_SKILLS_SOCKET", undefined);
      expect((await search(query)).details).toMatchObject({ skills: [] });
      vi.stubEnv("OPENCLAW_SEMANTIC_SKILLS_SOCKET", socketPath);
      expect((await search("metronome")).details).toMatchObject({
        skills: [{ name: "metronome" }],
      });
      expect(requests).toEqual([]);
      expect((await search(query)).details).toMatchObject({
        skills: [{ name: "ceilometer" }],
        hasMore: true,
      });
      expect(requests).toEqual([
        {
          method: "POST",
          url: "/v1/rank",
          body: {
            version: 1,
            query,
            catalog: [
              { id: "0", name: "ceilometer", description: "Measure cloud altitude" },
              { id: "1", name: "metronome", description: "Keep musical time" },
            ],
          },
        },
      ]);
      response = { version: 1, ids: ["0", "unknown"] };
      expect((await search(query)).details).toMatchObject({ skills: [] });
      status = 503;
      expect((await search(query)).details).toMatchObject({ skills: [] });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await rm(root, { recursive: true, force: true });
    }
  },
);
