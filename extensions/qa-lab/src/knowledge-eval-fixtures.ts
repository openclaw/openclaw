import assert from "node:assert/strict";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { z } from "zod";
import { discardIgnoredResponseBody } from "./ignored-response-body.js";

const upstream =
  "https://raw.githubusercontent.com/letta-ai/letta-leaderboard/802a794263279839f9384bfd518ca9da3d059d37/leaderboard/";
export const candidateModel = "gpt-4o-mini-2024-07-18";
export const judgeModel = "gpt-4.1-2025-04-14";

const order = `
update/062/r2 update/091/r1 update/079/r3 update/041/r1 update/080/r2 update/067/r1 update/054/r3
update/062/r1 update/080/r3 update/039/r1 update/040/r3 update/039/r3 update/067/r2 update/036/r2
update/077/r3 update/093/r3 update/090/r3 update/012/r1 update/091/r3 update/012/r3 update/041/r2
update/047/r3 update/090/retest2/r1 update/088/r3 update/094/r2 update/077/r2 update/016/r1 update/012/r2
update/080/r1 update/093/r1 update/040/r1 update/081/r2 update/079/r1 update/034/r1 update/054/r2
update/028/r1 update/016/r3 update/026/r2 update/005/r3 update/068/r2 update/068/r3 update/016/r2
update/003/r3 update/003/r2 update/067/r3 update/090/retest3/r1 update/005/r1 update/090/r2 update/084/r1
update/026/r1 update/054/r1 update/093/r2 update/005/r2 update/090/r1 update/068/r1 update/039/r2
update/081/r1 update/087/r3 update/034/r3 update/087/r2 update/081/r3 update/091/r2 update/036/r1
update/023/r1 update/084/r3 update/034/r2 update/047/r1 update/002/r3 update/090/retest4/r1 update/088/r1
update/002/r1 update/077/r1 update/023/r2 update/094/r3 update/040/r2 update/002/r2 update/041/r3
update/084/r2 update/026/r3 update/047/r2 update/094/r1 update/028/r2 update/023/r3 update/036/r3
update/062/r3 update/088/r2 update/087/r1 update/003/r1 update/079/r2 update/028/r3
`
  .trim()
  .split(/\s+/u);

type LettaRow = {
  facts: string[];
  question: string[];
  answer: string[];
  supporting_fact_indices: number[][];
  contradicting_facts: string[];
  contradicting_answers: string[];
};

export async function loadKnowledgeTrials() {
  async function read(file: string) {
    const { response, release } = await fetchWithSsrFGuard({
      url: upstream + file,
      auditContext: "qa-lab-knowledge-fixture",
    });
    try {
      if (!response.ok) {
        await discardIgnoredResponseBody(response);
        throw new Error(`Could not load Letta fixture ${file} (HTTP ${response.status}).`);
      }
      return await response.text();
    } finally {
      await release();
    }
  }
  const [data, grader] = await Promise.all([
    read("letta_bench/letta_bench_gen_200.jsonl"),
    read("utils.py"),
  ]);
  const rubric = /GRADER_TEMPLATE = """([\s\S]+?)"""\.strip\(\)/u.exec(grader)?.[1]?.trim();
  assert.ok(rubric, "Letta answer rubric missing");
  const questions = data
    .trim()
    .split("\n")
    .flatMap((line) => {
      const row: LettaRow = JSON.parse(line);
      return row.question.map((question, index) => {
        const indices = row.supporting_fact_indices[index];
        assert.ok(indices, "Letta question has no supporting facts");
        return {
          question,
          facts: row.facts,
          old: z.string().parse(row.answer[index]),
          gold: z.string().parse(row.contradicting_answers[index]),
          correction: z.string().parse(row.contradicting_facts[index]),
          support: indices.map((i) => z.string().parse(row.facts[i])),
        };
      });
    });
  return {
    rubric,
    trials: order.map((id) => {
      const [, number] = id.split("/");
      const seed = Number(id.at(-1));
      const fixture = questions[Number(number) - 1];
      assert.ok(fixture, `Missing Letta question for ${id}`);
      return { id, seed, fixture };
    }),
  };
}
export type KnowledgeTrial = Awaited<ReturnType<typeof loadKnowledgeTrials>>["trials"][number];
