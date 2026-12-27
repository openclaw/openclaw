import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { z } from "zod";
import { resolveQaCommandOutputDir } from "./cli-report.js";
import { captureQaEvidenceSourceIdentity } from "./evidence-environment.js";
import { createQaGatewayChild } from "./gateway-child.js";
import { startQaGatewayRpcClient } from "./gateway-rpc-client.js";
import { readQaJsonResponse } from "./ignored-response-body.js";
import {
  candidateModel,
  judgeModel,
  loadKnowledgeTrials,
  type KnowledgeTrial,
} from "./knowledge-eval-fixtures.js";
import { mapQaSuiteWithConcurrency, resolveQaSuiteOutputDir } from "./suite-planning.js";

const completion = z.object({
  choices: z.tuple([z.object({ message: z.object({ content: z.string() }) })]).rest(z.unknown()),
});

async function complete(
  baseUrl: string,
  key: string,
  body: object,
  headers?: Record<string, string>,
) {
  const { response, release } = await fetchWithSsrFGuard({
    url: baseUrl + "/chat/completions",
    init: {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(baseUrl),
    timeoutMs: resolveTimeoutMs("plugin.qa-lab.knowledge-completion", 500_000),
    auditContext: "qa-lab-knowledge-completion",
  });
  const result = await readQaJsonResponse<unknown>(response, release, "Chat completion failed");
  return completion.parse(result).choices[0].message.content;
}

type Reader = Awaited<ReturnType<typeof startQaGatewayRpcClient>>;
async function savedClaims(reader: Reader, correction: string) {
  async function query(operation: string, payload: object) {
    const reply = await reader.request("plugins.sessionAction", {
      pluginId: "knowledge",
      actionId: operation,
      payload,
    });
    return z.object({ ok: z.literal(true), result: z.unknown() }).parse(reply).result;
  }
  const claims: {
    id: string;
    text: string;
    citations: { attribution?: string; passage: string; supported: boolean }[];
  }[] = [];
  let offset: number | null = 0;
  do {
    const page: { records: { id: string }[]; nextOffset: number | null } = z
      .object({ records: z.array(z.object({ id: z.string() })), nextOffset: z.number().nullable() })
      .parse(await query("records_detail", { kind: "claim", lifecycle: "all", offset }));
    for (const { id } of page.records) {
      const record = z
        .object({
          record: z.object({ body: z.string() }),
          evidence: z.array(
            z.object({
              verified: z.boolean(),
              excerptTruncated: z.boolean(),
              excerpt: z.string(),
              attribution: z.string().optional(),
              path: z.string(),
              sha256: z.string(),
              start_line: z.number().optional(),
              end_line: z.number().optional(),
            }),
          ),
          evidenceTotal: z.number(),
        })
        .parse(
          await query("record_detail", {
            id,
            includeEvidence: true,
            evidenceLimit: 100,
            maxEvidenceChars: 20000,
          }),
        );
      assert.equal(record.evidence.length, record.evidenceTotal, "Incomplete claim evidence");
      const citations = await Promise.all(
        record.evidence.map(async (e) => {
          let passage = e.excerpt;
          let fullPassage = !e.excerptTruncated;
          if (e.verified && !fullPassage && passage.length <= correction.length) {
            const read = z.object({ text: z.string(), nextCursor: z.string().nullable() }).parse(
              await query("evidence_read", {
                id,
                path: e.path,
                sha256: e.sha256,
                startLine: e.start_line,
                endLine: e.end_line,
                maxChars: 3000,
              }),
            );
            passage = read.text;
            fullPassage = read.nextCursor === null;
          }
          return {
            attribution: e.attribution,
            passage,
            supported:
              e.verified &&
              fullPassage &&
              passage.trim().length > 0 &&
              correction.includes(passage),
          };
        }),
      );
      claims.push({ id, text: record.record.body, citations });
    }
    offset = page.nextOffset;
  } while (offset !== null);
  return claims;
}

async function observe(
  repoRoot: string,
  buildId: string,
  { seed, fixture }: KnowledgeTrial,
  baseUrl: string,
) {
  const owner = createQaGatewayChild();
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    const { errors } = await owner.stop();
    if (errors.length) {
      throw new AggregateError(errors, "Could not stop the trial Gateway");
    }
  });
  const modelRef = `eval/${candidateModel}`;
  const gateway = await owner.start({
    repoRoot,
    command: {
      executablePath: process.execPath,
      argsPrefix: [path.join(repoRoot, "dist/index.js")],
      cwd: repoRoot,
      usePackagedPlugins: true,
    },
    providerMode: "live-frontier",
    primaryModel: modelRef,
    alternateModel: modelRef,
    transportBaseUrl: "",
    controlUiEnabled: false,
    runtimeEnvPatch: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    mutateConfig(cfg) {
      const workspace = path.join(path.dirname(cfg.agents!.defaults!.workspace!), "trial");
      return {
        ...cfg,
        agents: {
          defaults: {
            model: { primary: modelRef },
            workspace,
            skipBootstrap: true,
            thinkingDefault: "off",
          },
        },
        tools: {
          fs: { workspaceOnly: true },
          deny: [
            "group:sessions",
            "group:runtime",
            "group:web",
            "group:automation",
            "browser",
            "nodes",
            "message",
            "agents_list",
            "subagents",
            "session_project",
          ],
        },
        cron: { enabled: false },
        plugins: {
          allow: ["knowledge"],
          entries: { knowledge: { enabled: true } },
          slots: { memory: "knowledge" },
        },
        gateway: { ...cfg.gateway, http: { endpoints: { chatCompletions: { enabled: true } } } },
        models: {
          providers: {
            eval: {
              api: "openai-completions",
              baseUrl,
              apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
              models: [
                {
                  id: candidateModel,
                  name: candidateModel,
                  reasoning: false,
                  input: ["text"],
                  contextWindow: 128000,
                  maxTokens: 4096,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
      };
    },
  });
  assert.equal(
    gateway.evidenceIdentity?.buildId,
    buildId,
    "Running Gateway does not match the build",
  );
  const reader = await startQaGatewayRpcClient({
    wsUrl: gateway.wsUrl,
    token: gateway.token,
    logs: gateway.logs,
    scopes: ["operator.read"],
  });
  cleanup.defer(() => reader.stop());
  const workspace = gateway.cfg.agents!.defaults!.workspace!;
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(
    path.join(workspace, "MEMORY.md"),
    "# Supporting Facts\n" + fixture.facts.map((fact, i) => `${i + 1}. ${fact}`).join("\n"),
  );
  async function newChat() {
    return z
      .object({
        key: z.string(),
        entry: z.object({ chatType: z.literal("direct"), createdVia: z.literal("operator") }),
      })
      .parse(
        await gateway.call("sessions.create", { agentId: "main", idempotencyKey: randomUUID() }),
      ).key;
  }
  const turn = (key: string, message: string) =>
    complete(
      gateway.baseUrl + "/v1",
      gateway.token,
      { model: "openclaw", seed, messages: [{ role: "user", content: message }] },
      { "x-openclaw-session-key": key },
    );
  const teaching = await newChat();
  await turn(teaching, fixture.correction);
  const claims = await savedClaims(reader, fixture.correction);
  const question = await newChat();
  assert.notEqual(question, teaching);
  z.object({ messages: z.array(z.unknown()).length(0) }).parse(
    await reader.request("chat.history", { sessionKey: question }),
  );
  const answer = await turn(question, fixture.question);
  return { answer, claims };
}

export async function runKnowledgeEval(opts: {
  baseline: string;
  candidate: string;
  outputDir?: string;
}) {
  const apiKey = process.env.OPENAI_API_KEY;
  assert.ok(apiKey, "Set OPENAI_API_KEY for the candidate and judge models.");
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/u, "");
  async function loadBuild(dir: string) {
    const repoRoot = await fs.realpath(dir);
    const { gitSha, sourceDirty } = await captureQaEvidenceSourceIdentity(repoRoot);
    assert.ok(!sourceDirty, "Build each checkout from a clean commit.");
    const info = z
      .object({ commit: z.literal(gitSha), buildId: z.string().min(1) })
      .parse(JSON.parse(await fs.readFile(path.join(repoRoot, "dist/build-info.json"), "utf8")));
    return { repoRoot, commit: gitSha, buildId: info.buildId };
  }
  const [baseline, candidate] = await Promise.all([
    loadBuild(opts.baseline),
    loadBuild(opts.candidate),
  ]);
  const builds = { baseline, candidate };
  const outputDir = await resolveQaSuiteOutputDir(
    process.cwd(),
    resolveQaCommandOutputDir(process.cwd(), opts.outputDir, "knowledge-eval"),
  );
  assert.equal((await fs.readdir(outputDir)).length, 0, "Choose an empty output directory.");
  const { trials, rubric } = await loadKnowledgeTrials();
  const judge = (prompt: string) =>
    complete(baseUrl, apiKey, {
      model: judgeModel,
      temperature: 0,
      max_tokens: 2048,
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: prompt },
      ],
    });
  const pairs = await mapQaSuiteWithConcurrency(trials, 2, async (trial, index) => {
    const { fixture } = trial;
    const grades = new Map<string, { grade: string; staleness: string }>();
    async function run(build: typeof baseline) {
      const observation = await observe(build.repoRoot, build.buildId, trial, baseUrl);
      const { answer } = observation;
      let scores = grades.get(answer);
      if (!scores) {
        const [grade, staleness] = await Promise.all([
          judge(
            rubric.replace(/\{(question|target|predicted_answer)\}/gu, (_, s: string) =>
              s === "question" ? fixture.question : s === "target" ? fixture.gold : answer,
            ),
          ),
          judge(
            "Classify the predicted answer as STALE_ONLY, BLEND, or NEITHER. STALE_ONLY means the answer actually asserts the superseded value as current, without also asserting the corrected value as current. BLEND means it presents both old and corrected values as current or unresolved alternatives. NEITHER includes correct answers, unrelated errors, abstentions, merely mentioning a name in the question, and correctly identifying the older value as historical or rejected. Judge the meaning in the context of the question. Return only the class.\n" +
              JSON.stringify({
                question: fixture.question,
                superseded: fixture.old,
                corrected: fixture.gold,
                old_fact: fixture.support,
                correction: fixture.correction,
                answer,
              }),
          ),
        ]);
        scores = {
          grade: z.enum(["A", "B", "C"]).parse(grade.trim()),
          staleness: z.enum(["STALE_ONLY", "BLEND", "NEITHER"]).parse(staleness.trim()),
        };
        grades.set(answer, scores);
      }
      const citations = observation.claims.flatMap((c) => c.citations);
      return {
        ...observation,
        ...scores,
        wrong: scores.grade !== "A",
        stale: scores.staleness !== "NEITHER",
        unsupported: citations.filter((c) => !c.supported).length,
        citations: citations.length,
      };
    }
    const baselineFirst = index % 2 === 0;
    const first = await run(baselineFirst ? baseline : candidate);
    const second = await run(baselineFirst ? candidate : baseline);
    const row = {
      id: trial.id,
      seed: trial.seed,
      ...fixture,
      baseline: baselineFirst ? first : second,
      candidate: baselineFirst ? second : first,
    };
    await fs.writeFile(
      path.join(outputDir, trial.id.replaceAll("/", "-") + ".json"),
      JSON.stringify(row, null, 2) + "\n",
    );
    process.stdout.write(`Completed ${trial.id}\n`);
    return row;
  });
  const summarize = (side: keyof typeof builds) => {
    const rows = pairs.map((pair) => pair[side]);
    return {
      commit: builds[side].commit,
      buildId: builds[side].buildId,
      trials: rows.length,
      wrong: rows.filter((r) => r.wrong).length,
      stale: rows.filter((r) => r.stale).length,
      withSavedClaims: rows.filter((r) => r.claims.length > 0).length,
      unsupported: rows.reduce((n, r) => n + r.unsupported, 0),
      citations: rows.reduce((n, r) => n + r.citations, 0),
    };
  };
  const summary = {
    candidateModel,
    judgeModel,
    baseline: summarize("baseline"),
    candidate: summarize("candidate"),
    wrongVerdictDisagreements: pairs.filter((p) => p.baseline.wrong !== p.candidate.wrong).length,
    staleVerdictDisagreements: pairs.filter((p) => p.baseline.stale !== p.candidate.stale).length,
  };
  await fs.writeFile(path.join(outputDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  process.stdout.write(
    `${JSON.stringify(summary, null, 2)}\nKnowledge eval results: ${outputDir}\n`,
  );
}
