import { expect, it, onTestFinished, vi } from "vitest";
import {
  decisionOptions,
  warmPreparedDecisionHttp,
} from "../agents/decision-inference.test-support.js";
import { isRecordedModelFallbackStop } from "../agents/model-fallback-stop.js";
import { prepareOpenClawModelProfiles } from "../agents/model-profile.js";
import * as builtIn from "../agents/model-profiles/built-in.js";
import { listDecisionModels } from "../gateway/server-methods/models-list-capabilities.js";
import { withRerank } from "./rerank.test-support.js";
import { evaluateDecisionV2InRegistry } from "./runtime.js";
import type { DecisionBatchV2 } from "./types-v2.js";

const batch: DecisionBatchV2 = {
  state: { type: "text", text: "How do I reset the router?" },
  questions: {
    page: { type: "boolean", instructions: "Router reset steps" },
    topic: { type: "choice", criteria: { network: "Networking help", billing: null } },
  },
};

it.each([
  ["a keyless Cohere-style", undefined, "documents"],
  ["a keyed Cohere-style", "synthetic-rerank-key", "documents"],
  ["a TEI-style", undefined, "texts"],
] as const)(
  "answers Boolean and Choice questions through %s /rerank server",
  async (_label, apiKey, field) =>
    withRerank(
      field,
      apiKey,
      () => {},
      async ({ config, registry, run, requests }) => {
        await warmPreparedDecisionHttp(
          registry,
          config,
          batch,
          decisionOptions({ agentId: "main" }),
        );
        expect(requests).toHaveLength(0);
        const outcome = await evaluateDecisionV2InRegistry(
          batch,
          decisionOptions({ agentId: "main" }),
          registry,
          config,
        );
        expect(
          outcome,
          outcome.status === "unavailable" ? outcome.reason : undefined,
        ).toMatchObject({
          status: "ok",
          result: {
            model: "bge-reranker-v2-m3",
            answers: {
              page: { type: "boolean", probabilityTrue: 0.91 },
              topic: {
                type: "choice",
                choice: "network",
                probabilities: { network: 0.62, billing: 0.08 },
              },
            },
          },
          provenance: { providerId: "rerank" },
        });
        const catalog = await run.snapshot.loadFullModelCatalog!({ refresh: true, wait: true });
        expect(
          listDecisionModels({
            config,
            snapshot: run.snapshot.metadataSnapshot,
            catalog: catalog!.entries,
          }),
        ).toContainEqual(
          expect.objectContaining({
            provider: "rerank",
            id: "bge-reranker-v2-m3",
            pluginId: "rerank",
          }),
        );
        expect(requests.at(-1)).toEqual({
          path: "/v1/rerank",
          auth: apiKey ? `Bearer ${apiKey}` : undefined,
          body: {
            model: "bge-reranker-v2-m3",
            query: "How do I reset the router?",
            [field]: ["Router reset steps", "Networking help", "billing"],
          },
        });
        expect(requests).toHaveLength(field === "texts" ? 2 : 1);
        if (field === "texts") {
          const next = await evaluateDecisionV2InRegistry(
            batch,
            decisionOptions({ agentId: "main" }),
            registry,
            config,
          );
          expect(next).toMatchObject({ status: "ok", provenance: { providerId: "rerank" } });
          expect(requests).toHaveLength(3);
          expect(
            requests.map(({ body }) =>
              Object.keys(body).filter((key) => key === "documents" || key === "texts"),
            ),
          ).toEqual([["documents"], ["texts"], ["texts"]]);
        }
      },
    ),
);

it("sorts a list only when rerank reasoning stays omitted", async () => {
  const sort: DecisionBatchV2 = {
    state: {
      type: "list",
      items: [
        { id: "manual", content: "Router reset" },
        { id: "invoice", content: { topic: "billing" } },
      ],
    },
    questions: { relevance: { type: "sort", instructions: "Router help" } },
  };
  await withRerank(
    "documents",
    undefined,
    () => {},
    async ({ config, registry, requests }) => {
      const evaluate = (reasoning?: "auto") =>
        evaluateDecisionV2InRegistry(
          sort,
          decisionOptions({ agentId: "main", reasoning }),
          registry,
          config,
        );
      await expect(evaluate("auto")).resolves.toEqual({
        status: "unavailable",
        reason: "unsupported-input",
      });
      expect(requests).toHaveLength(0);

      const profile = prepareOpenClawModelProfiles(
        {
          schemaVersion: 2,
          profiles: [
            {
              apiVersion: "agentprofiles.io/v2",
              kind: "AgentProfile",
              metadata: { namespace: "fixture", name: "rerank" },
              appliesTo: { providers: ["rerank"], tasks: ["decision"] },
              spec: { common: { behavior: { decision: { reasoning: "auto" } } } },
            },
          ],
          bindings: [],
        },
        { fallbackProfileId: "fixture/rerank" },
      );
      const resolve = vi
        .spyOn(builtIn, "resolveBuiltInModelProfile")
        .mockImplementationOnce(profile);
      onTestFinished(() => resolve.mockRestore());
      const rejected = evaluate();
      await expect(rejected).rejects.toThrow(
        'does not support model profile fixture/rerank reasoning "auto"',
      );
      await expect(rejected).rejects.toSatisfy(isRecordedModelFallbackStop);
      expect(requests).toHaveLength(0);

      await expect(evaluate()).resolves.toMatchObject({
        status: "ok",
        result: { answers: { relevance: { type: "sort", order: ["manual", "invoice"] } } },
      });
      expect(requests).toEqual([
        {
          path: "/v1/rerank",
          auth: undefined,
          body: {
            model: "bge-reranker-v2-m3",
            query: "Router help",
            documents: ["Router reset", '{"topic":"billing"}'],
          },
        },
      ]);
    },
  );
});

it.each([
  ["during preparation", 2, 0],
  ["between the first request and its retry", Infinity, 1],
] as const)(
  "sends nothing more once caller authority is revoked %s",
  async (_label, okCalls, sent) => {
    let revoked = false;
    let calls = 0;
    const assertCurrent = () => {
      calls += 1;
      if (revoked || calls > okCalls) {
        revoked = true;
        throw new Error("Knowledge grant revoked");
      }
    };
    await withRerank(
      "texts",
      undefined,
      () => {
        revoked = true;
      },
      async ({ config, registry, requests }) => {
        await expect(
          evaluateDecisionV2InRegistry(
            batch,
            { ...decisionOptions({ agentId: "main" }), assertCurrent },
            registry,
            config,
          ),
        ).rejects.toThrow("Knowledge grant revoked");
        expect(requests).toHaveLength(sent);
      },
    );
  },
);
