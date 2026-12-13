import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { SkillSnapshot } from "../types.js";
import { projectSemanticSkillPrompt } from "./semantic-skill-prompt.js";
import { formatSkillsForPromptCore } from "./skill-contract.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }));
vi.mock("../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => log,
}));

const catalog = ["automate", "calendar"].map((name) => ({
  name,
  description: `Complete description for ${name}`,
  filePath: `/example/${name}/SKILL.md`,
  baseDir: `/example/${name}`,
  source: "openclaw-workspace",
}));
const snapshot: SkillSnapshot = {
  skills: catalog.map(({ name }) => ({ name })),
  prompt: formatSkillsForPromptCore(catalog),
  discoverySkills: catalog,
  resolvedSkills: catalog,
};

it.skipIf(process.platform === "win32")(
  "projects full descriptions by authorized IDs without mutating the snapshot",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "skill-rank-"));
    const socketPath = join(directory, "rank.sock");
    let ids = ["1"];
    let seen = "";
    const server = createServer((request, response) => {
      request.setEncoding("utf8");
      let body = "";
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        seen = body;
        response.end(JSON.stringify({ version: 1, ids }));
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      const input = { query: "Review upcoming appointments", snapshot, socketPath };
      const projected = await projectSemanticSkillPrompt(input);
      expect(projected).toContain("Complete description for calendar");
      expect(projected).not.toContain("<name>automate</name>");
      expect(snapshot.prompt).toContain("<name>automate</name>");
      expect(JSON.parse(seen)).toEqual({
        version: 1,
        query: input.query,
        catalog: catalog.map(({ name, description }, index) => ({
          id: String(index),
          name,
          description,
        })),
      });
      const expanded = Array.from({ length: 21 }, (_, index) => ({
        ...catalog[0]!,
        name: `permitted-${index}`,
      }));
      const expandedSnapshot: SkillSnapshot = {
        skills: expanded.map(({ name }) => ({ name })),
        prompt: formatSkillsForPromptCore(expanded),
        discoverySkills: expanded,
        resolvedSkills: expanded,
      };
      ids = expanded.slice(0, 20).map((_, index) => String(index));
      expect(
        (await projectSemanticSkillPrompt({ ...input, snapshot: expandedSnapshot }))?.match(
          /<skill>/g,
        ),
      ).toHaveLength(20);
      ids.push("20");
      expect(await projectSemanticSkillPrompt({ ...input, snapshot: expandedSnapshot })).toBe(
        expandedSnapshot.prompt,
      );
      ids = ["1", "unknown"];
      expect(await projectSemanticSkillPrompt(input)).toBe(snapshot.prompt);
      expect(await projectSemanticSkillPrompt({ ...input, query: "$automate" })).toBe(
        snapshot.prompt,
      );
      expect(await projectSemanticSkillPrompt({ ...input, socketPath: undefined })).toBe(
        snapshot.prompt,
      );
      expect(await projectSemanticSkillPrompt({ ...input, supported: false })).toBe(
        snapshot.prompt,
      );
      expect(
        await projectSemanticSkillPrompt({ ...input, socketPath: join(directory, "missing") }),
      ).toBe(snapshot.prompt);
      expect(
        await projectSemanticSkillPrompt({ ...input, socketPath: join(directory, "missing") }),
      ).toBe(snapshot.prompt);
      expect(log.warn).toHaveBeenCalledTimes(1);
      ids = ["1"];
      expect(await projectSemanticSkillPrompt(input)).toContain(
        "Complete description for calendar",
      );
      expect(log.info).toHaveBeenCalledWith("Semantic skill discovery recovered");
      expect(log.debug).toHaveBeenCalledWith(
        "Semantic skill discovery",
        expect.objectContaining({
          status: "applied",
          candidateCount: 1,
        }),
      );
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await rm(directory, { recursive: true });
    }
  },
);
