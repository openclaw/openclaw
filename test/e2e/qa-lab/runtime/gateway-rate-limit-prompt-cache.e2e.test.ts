import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { isInternalRuntimeContextCarrierText } from "../../../../extensions/qa-lab/api.js";
import { createQaLiveLaneGateway } from "../../../../extensions/qa-lab/runtime-api.js";
import { runQaGatewayFixture, stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { sendChat, waitForRun } from "./gateway-recovery.test-support.js";

const requestsSchema = z.array(
  z.object({
    cursor: z.number().int(),
    model: z.string(),
    raw: z.string(),
    errorCode: z.string().optional(),
  }),
);
const inputSchema = z.object({
  previous_response_id: z.string().optional(),
  input: z.array(z.record(z.string(), z.unknown())),
});

function isRuntimeContextCarrier(item: Record<string, unknown>): boolean {
  const content = item.content;
  return (
    item.role === "user" &&
    Array.isArray(content) &&
    content.length === 1 &&
    typeof content[0]?.text === "string" &&
    isInternalRuntimeContextCarrierText(content[0].text)
  );
}

const engineId = "retry-summary";

async function writeSummaryEngine(root: string) {
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: engineId, version: "1.0.0", openclaw: { extensions: ["./index.cjs"] } }),
  );
  await fs.writeFile(
    path.join(root, "openclaw.plugin.json"),
    JSON.stringify({ id: engineId, configSchema: { type: "object", additionalProperties: false } }),
  );
  await fs.writeFile(
    path.join(root, "index.cjs"),
    `module.exports = {id: "retry-summary", register(api) {
    api.registerContextEngine("retry-summary", () => ({
      info: {id:"retry-summary",name:"Retry summary",ownsCompaction:true,transcriptSemantics:{currentTurnFence:"before-current-turn-entry-v1",turnAdvancementIdempotency:"atomic-idempotent-v1"}},
      async ingest(){return {ingested:false}},
      async assemble(){return {messages:[{role:"user", content:"QA_PRIOR_SUMMARY",timestamp:1}],estimatedTokens:10}},
      async compact(){return {ok:true,compacted:false}},
      async commitTurn(){return {status:"committed"}},
      async dispose(){}
    }));
  }};`,
  );
}

it.for(["legacy", "summary", "summary-initial"])(
  "keeps the provider input prefix across a rate-limited retry (%s)",
  { timeout: 180_000 },
  async (engine, { onTestFinished }) => {
    const initial = engine === "summary-initial";
    const root =
      engine !== "legacy" ? await fs.mkdtemp(path.join(os.tmpdir(), "retry-summary-")) : undefined;
    if (root) {
      onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
      await writeSummaryEngine(root);
    }
    const gatewayOwner = createQaLiveLaneGateway();
    await runQaGatewayFixture(
      async () => {
        const { gateway, mock } = await gatewayOwner.start({
          repoRoot: process.cwd(),
          providerMode: "mock-openai",
          primaryModel: "mock-openai/gpt-5.6-luna",
          alternateModel: "mock-openai/gpt-5.6-luna-alt",
          transport: { requiredPluginIds: [], createGatewayConfig: () => ({}) },
          transportBaseUrl: "http://127.0.0.1",
          controlUiEnabled: false,
          mutateConfig: (cfg) =>
            root
              ? {
                  ...cfg,
                  plugins: {
                    ...cfg.plugins,
                    enabled: true,
                    allow: [...(cfg.plugins?.allow ?? []), engineId],
                    load: { paths: [...(cfg.plugins?.load?.paths ?? []), root] },
                    slots: { ...cfg.plugins?.slots, contextEngine: engineId },
                    entries: { ...cfg.plugins?.entries, [engineId]: { enabled: true } },
                  },
                }
              : cfg,
        });
        const provider = expectDefined(mock, "mock provider");
        const sessionKey = `agent:qa:gateway-rate-limit-cache-${randomUUID()}`;
        const marker = randomUUID();
        const turns = [
          initial
            ? `Provider HTTP 429 initial QA check ${marker}: reply exactly FIRST_REQUEST_OK.`
            : `Provider HTTP 429 after tool QA check ${marker}: read QA_KICKOFF_TASK.md, then reply.`,
          "Gateway chat RPC QA. Reply exactly `RATE_LIMIT_CACHE_TURN_TWO_OK`.",
        ];

        for (const message of root ? turns.slice(0, 1) : turns) {
          const started = await sendChat(gateway, sessionKey, message);
          expect(started.status).toBe("started");
          expect(await waitForRun(gateway, started.runId)).toMatchObject({ status: "ok" });
        }
        const response = await fetch(`${provider.baseUrl}/debug/requests`);
        const requests = requestsSchema
          .parse(await response.json())
          .filter((entry) => entry.model === "gpt-5.6-luna")
          .toSorted((a, b) => a.cursor - b.cursor);
        expect(
          requests.filter((entry) => entry.errorCode === "rate_limit_exceeded"),
          "one request was rate limited",
        ).toHaveLength(1);
        if (!root) {
          expect(requests.at(-1)?.raw).toContain("RATE_LIMIT_CACHE_TURN_TWO_OK");
        }

        const inputs = requests.map((entry) => {
          const body = inputSchema.parse(JSON.parse(entry.raw));
          expect(body.previous_response_id).toBeUndefined();
          return body.input
            .filter((item) => !isRuntimeContextCarrier(item))
            .map((item) => JSON.stringify(item));
        });
        const failed = requests.findIndex((entry) => entry.errorCode === "rate_limit_exceeded");
        if (initial) {
          expect(failed).toBe(0);
        }
        const retry = expectDefined(inputs[failed + 1], "post-429 request");
        const facts = (items: string[]) => ({
          summary: items.filter((i) => i.includes("QA_PRIOR_SUMMARY")).length,
          user: items.filter((i) => i.includes(marker)).length,
          calls: items.filter((i) => JSON.parse(i).type === "function_call").length,
          results: items.filter((i) => JSON.parse(i).type === "function_call_output").length,
        });
        expect(facts(inputs[failed]!)).toEqual({
          summary: root ? 1 : 0,
          user: 1,
          calls: initial ? 0 : 1,
          results: initial ? 0 : 1,
        });
        expect(facts(retry)).toEqual(facts(inputs[failed]!));
        for (const [offset, current] of inputs.slice(1).entries()) {
          const previous = inputs[offset]!;
          expect(
            current.slice(0, previous.length),
            `request ${offset + 2} (cursor ${requests[offset + 1]!.cursor}) prefix`,
          ).toEqual(previous);
        }
      },
      () => stopQaGatewayFixture(gatewayOwner),
    );
  },
);
