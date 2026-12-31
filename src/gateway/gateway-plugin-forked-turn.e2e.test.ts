import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import {
  assertStableProviderPrefix,
  snapshotProviderPrefix,
} from "../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { createDeferred } from "../../test/helpers/promise.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntry,
  loadTranscriptEventsSync,
  patchSessionEntryWithKey,
} from "../config/sessions/session-accessor.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { revokePluginRecord } from "../plugins/registry-lifecycle.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { getActiveGatewayRootWorkHolders } from "../process/gateway-work-admission.js";
import { type Turn, withForkGateway } from "./gateway-plugin-forked-turn.test-support.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";

describe("plugin forked turns through the real Gateway", () => {
  it(
    "runs a hidden fork that executes only the plugin's own tool, settles inside admission, and refuses replaced sessions",
    { timeout: 150_000 },
    async () => {
      await withForkGateway(
        (config) => config,
        async (fixture) => {
          const { proof, forkRequests } = fixture;
          const turn = await fixture.dashboardTurn(
            `agent:main:dashboard:direct:fork-proof-${randomUUID()}`,
          );
          const { sessionKey, sessionId, entryId, scope } = turn;
          const transcript = () => loadTranscriptEventsSync({ ...scope, sessionId });

          await expect(fixture.fork(turn, { tools: ["process"] })).resolves.toMatchObject({
            ok: false,
            message: expect.stringContaining('may not add core tool "process"'),
          });
          await expect(fixture.fork(turn, { tools: ["fork_other_note"] })).resolves.toMatchObject({
            ok: false,
            message: expect.stringContaining(
              'does not uniquely own subagent tool "fork_other_note"',
            ),
          });
          await expect(
            fixture.fork(turn, { through: { sessionId: "stale", entryId } }),
          ).resolves.toMatchObject({
            ok: false,
            message: expect.stringContaining("was reset or replaced"),
          });
          await expect(
            fixture.fork(turn, { through: { sessionId, entryId: "missing" } }),
          ).resolves.toMatchObject({
            ok: false,
            message: expect.stringContaining('has no active entry "missing"'),
          });
          expect(forkRequests).toEqual([]);

          await expect
            .poll(() => proof.agentEnds.find((end) => end.sessionKey === sessionKey))
            .toEqual({ sessionKey, completedTurn: { sessionId, entryId } });
          const completedTurn = proof.agentEnds.find((end) => end.sessionKey === sessionKey)
            ?.completedTurn as { sessionId: string; entryId: string };

          const before = JSON.stringify(transcript());
          const runId = `fork-proof-${randomUUID()}`;
          const release = createDeferred();
          const started = createDeferred();
          proof.hold = { started, release: release.promise };
          const pending = fixture.fork(turn, { runId, through: completedTurn });
          await started.promise;
          expect(getActiveGatewayRootWorkHolders()).toContain("plugin:fork-proof:session-fork");
          release.resolve();
          await expect(pending).resolves.toEqual({
            ok: true,
            result: { status: "settled", runId, value: "settled-value" },
          });
          expect(getActiveGatewayRootWorkHolders()).not.toContain("plugin:fork-proof:session-fork");
          expect(proof.settled).toEqual([
            {
              ok: true,
              runId,
              readOnly: false,
              model: { provider: "mock-openai", model: "fork-proof" },
              text: "FORK_DONE",
              source: { sessionId, lifecycleRevision: expect.anything() },
              error: undefined,
            },
          ]);
          expect(proof.toolCalls).toEqual([
            {
              args: { note: "fork saw the turn" },
              backgroundRun: { sourceSessionKey: sessionKey, ownerPluginId: "fork-proof" },
              runId,
              senderIsOwner: true,
            },
          ]);
          expect(forkRequests[0]?.tools).toEqual(fixture.foregroundRequests.at(-1)?.tools);
          expect(forkRequests[0]?.model).toBe(fixture.foregroundRequests[0]?.model);
          expect(JSON.stringify(transcript())).toBe(before);

          const firstGeneration = proof.settled[0]?.source as { lifecycleRevision?: unknown };
          await fixture.client.request("sessions.reset", { key: sessionKey });
          const resetEntry = loadSessionEntry(scope);
          expect(resetEntry?.sessionId).toBe(sessionId);
          await expect(fixture.fork(turn, {})).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });
          expect(proof.settled[1]?.source).toEqual({
            sessionId,
            lifecycleRevision: resetEntry?.lifecycleRevision,
          });
          expect(resetEntry?.lifecycleRevision).not.toBe(firstGeneration.lifecycleRevision);

          const forkCalls = forkRequests.length;
          await fixture.patchConfig({ tools: { deny: ["fork_proof_note"] } });
          await expect
            .poll(async () => fixture.fork(turn, {}), { timeout: 30_000, interval: 500 })
            .toEqual({ ok: true, result: { status: "refused", reason: "tool_policy" } });
          expect(forkRequests).toHaveLength(forkCalls);
        },
      );
    },
  );

  it(
    "checks policy as the anchored turn's sender and keeps the turn's model",
    { timeout: 150_000 },
    async () => {
      await withForkGateway(
        (config) => ({
          ...config,
          tools: { ...config.tools, toolsBySender: { "id:42": { deny: ["fork_proof_note"] } } },
        }),
        async (fixture) => {
          const blocked = await fixture.channelTurn(
            `agent:main:telegram:direct:fork-proof-42-${randomUUID()}`,
            "42",
          );
          const allowed = await fixture.channelTurn(
            `agent:main:telegram:direct:fork-proof-7-${randomUUID()}`,
            "7",
          );
          await expect(fixture.fork(blocked, {})).resolves.toEqual({
            ok: true,
            result: { status: "refused", reason: "tool_policy" },
          });
          expect(fixture.forkRequests).toEqual([]);
          await expect(fixture.fork(allowed, {})).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });
          expect(fixture.proof.toolCalls).toEqual([
            expect.objectContaining({ senderIsOwner: true }),
          ]);
          expect(fixture.forkRequests[0]?.model).toBe(fixture.foregroundRequests.at(-1)?.model);

          fixture.foreground.toolCalls = 40;
          const longBlocked = await fixture.channelTurn(
            `agent:main:telegram:direct:fork-proof-long-42-${randomUUID()}`,
            "42",
          );
          expect(fixture.foreground.toolCalls).toBe(0);
          expect(
            loadTranscriptEventsSync({
              ...longBlocked.scope,
              sessionId: longBlocked.sessionId,
            }).length,
          ).toBeGreaterThan(64);
          const longForkCalls = fixture.forkRequests.length;
          await expect(fixture.fork(longBlocked, {})).resolves.toEqual({
            ok: true,
            result: { status: "refused", reason: "tool_policy" },
          });
          expect(fixture.forkRequests).toHaveLength(longForkCalls);

          const ingressBlocked = await fixture.ingressTurn(
            `agent:main:telegram:direct:fork-proof-ingress-42-${randomUUID()}`,
            "42",
          );
          const ingressAllowed = await fixture.ingressTurn(
            `agent:main:telegram:direct:fork-proof-ingress-7-${randomUUID()}`,
            "7",
          );
          const forkCalls = fixture.forkRequests.length;
          await expect(fixture.fork(ingressBlocked, {})).resolves.toEqual({
            ok: true,
            result: { status: "refused", reason: "tool_policy" },
          });
          expect(fixture.forkRequests).toHaveLength(forkCalls);
          await expect(fixture.fork(ingressAllowed, {})).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });

          const writer = await connectGatewayClient({
            url: `ws://127.0.0.1:${fixture.port}`,
            token: fixture.token,
            scopes: ["operator.write"],
          });
          try {
            await expect(
              fixture.fork(allowed, { provider: "mock-openai", model: "other-model" }, writer),
            ).resolves.toMatchObject({
              ok: false,
              message: expect.stringContaining("override is not authorized"),
            });
            await expect(
              fixture.fork(allowed, { provider: "mock-openai", model: "fork-proof" }, writer),
            ).resolves.toMatchObject({ ok: true, result: { status: "settled" } });
            expect(fixture.proof.toolCalls.at(-1)).toMatchObject({ senderIsOwner: false });
          } finally {
            await disconnectGatewayClient(writer);
          }
        },
      );
    },
  );

  it(
    "runs the fork on the auth profile the session's turns use",
    { timeout: 150_000 },
    async () => {
      const first = "mock-openai:first";
      const rotated = "mock-openai:rotated";
      await withForkGateway(
        (config) => {
          const { apiKey: _apiKey, ...mock } = expectDefined(
            config.models?.providers?.["mock-openai"],
            "mock provider",
          );
          return {
            ...config,
            auth: {
              profiles: {
                [first]: { provider: "mock-openai", mode: "api_key" },
                [rotated]: { provider: "mock-openai", mode: "api_key" },
              },
              order: { "mock-openai": [first, rotated] },
            },
            models: { ...config.models, providers: { "mock-openai": mock } },
          };
        },
        async (fixture) => {
          await persistAuthProfileBatch({
            profiles: [first, rotated].map((profileId) => ({
              profileId,
              credential: { type: "api_key", provider: "mock-openai", key: `key-${profileId}` },
            })),
          });
          await fixture.dashboardTurn(
            `agent:main:dashboard:direct:fork-proof-auth-${randomUUID()}`,
          );
          expect(fixture.authorizations.foreground.splice(0)).toEqual([`Bearer key-${first}`]);
          const sessionKey = `agent:main:dashboard:direct:fork-proof-auth-${randomUUID()}`;
          await fixture.client.request("sessions.create", { key: sessionKey });
          await patchSessionEntryWithKey(
            {
              agentId: "main",
              sessionKey,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            },
            () => ({ authProfileOverride: rotated, authProfileOverrideSource: "auto" }),
          );
          const turn = await fixture.dashboardTurn(sessionKey);
          expect(fixture.authorizations.foreground).toEqual([`Bearer key-${rotated}`]);
          await expect(fixture.fork(turn, {})).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });
          expect(fixture.authorizations.fork).toEqual([
            `Bearer key-${rotated}`,
            `Bearer key-${rotated}`,
          ]);
        },
      );
    },
  );

  it.each([
    { when: "it still fits", promptTokens: 172_000, maxTokens: 4_096, summaries: 0 },
    { when: "it no longer fits", promptTokens: 185_000, maxTokens: 4_096, summaries: 1 },
    { when: "its reply would not fit", promptTokens: 172_000, maxTokens: 32_000, summaries: 1 },
  ])(
    "writes $summaries summaries of a nearly full chat for a fork when $when",
    { timeout: 150_000 },
    async ({ promptTokens, maxTokens, summaries }) => {
      await withForkGateway(
        (config) => {
          const mock = expectDefined(config.models?.providers?.["mock-openai"], "mock provider");
          const model = expectDefined(mock.models[0], "mock model");
          return {
            ...config,
            models: {
              ...config.models,
              providers: {
                "mock-openai": {
                  ...mock,
                  models: [{ ...model, contextWindow: 200_000, maxTokens }],
                },
              },
            },
          };
        },
        async (fixture) => {
          const sessionKey = `agent:main:dashboard:direct:fork-proof-full-${randomUUID()}`;
          const message = "detail ".repeat(15_000);
          await fixture.dashboardTurn(sessionKey, message);
          await fixture.dashboardTurn(sessionKey, message);
          fixture.foreground.promptTokens = promptTokens;
          const turn = await fixture.dashboardTurn(sessionKey, message);
          await expect(fixture.fork(turn, {})).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });
          expect(fixture.summaryRequests).toHaveLength(summaries);
          expect(JSON.stringify(fixture.forkRequests[0]).includes("FORK_SUMMARY")).toBe(
            summaries > 0,
          );
          expect(fixture.proof.toolCalls).toHaveLength(1);
          expect(fixture.proof.settled).toEqual([
            expect.objectContaining({ ok: true, text: "FORK_DONE" }),
          ]);
        },
      );
    },
  );

  it(
    "drains an in-flight fork through settlement on reload and refuses the retired runtime",
    { timeout: 150_000 },
    async () => {
      await withForkGateway(
        (config) => config,
        async (fixture) => {
          const turn = await fixture.dashboardTurn(
            `agent:main:dashboard:direct:fork-proof-reload-${randomUUID()}`,
          );
          const through = { sessionId: turn.sessionId, entryId: turn.entryId };
          const started = createDeferred();
          const release = createDeferred();
          fixture.modelHold.current = { started, release: release.promise };
          await fixture.client.request("forkproof.start", { sessionKey: turn.sessionKey, through });
          await started.promise;
          await fixture.dashboardTurn(
            `agent:main:dashboard:direct:fork-proof-other-${randomUUID()}`,
          );
          const pending = fixture.proof.background;
          const forkProofRecord = () =>
            getActivePluginRegistry()?.plugins.find((plugin) => plugin.id === "fork-proof");
          const original = forkProofRecord();
          const retired = fixture.proof.runtimes[0];
          let reloaded = false;
          const reload = fixture.client
            .request(
              "plugins.reload",
              { plugins: [{ pluginId: "fork-proof" }] },
              { timeoutMs: 60_000 },
            )
            .then(() => {
              reloaded = true;
            });
          const instance = original ? getPluginInstance(original) : undefined;
          await expect
            .poll(() => instance?.replacementPending, { timeout: 30_000, interval: 50 })
            .toBe(true);
          expect(reloaded).toBe(false);
          expect(forkProofRecord()).toBe(original);
          release.resolve();
          await expect(pending).resolves.toMatchObject({
            ok: true,
            result: { status: "settled", value: "settled-value" },
          });
          expect(fixture.proof.toolCalls).toHaveLength(1);
          expect(fixture.proof.settled).toEqual([expect.objectContaining({ ok: true })]);
          await reload;
          expect(forkProofRecord()).not.toBe(original);

          await expect(
            retired?.runForkedTurn({
              sessionKey: turn.sessionKey,
              through,
              prompt: "Record one note about this conversation.",
              tools: ["fork_proof_note"],
              onSettled: () => "never",
            }),
          ).rejects.toThrow('Plugin "fork-proof" runtime is no longer active');
          expect(fixture.proof.toolCalls).toHaveLength(1);
          expect(fixture.proof.settled).toHaveLength(1);
        },
      );
    },
  );

  it(
    "keeps the parent's prompt prefix stable and sends deterministic fork prefixes",
    { timeout: 150_000 },
    async () => {
      await withForkGateway(
        (config) => config,
        async (fixture) => {
          const sessionKey = `agent:main:dashboard:direct:fork-proof-cache-${randomUUID()}`;
          const turn = await fixture.dashboardTurn(sessionKey);
          const parentRequest = expectDefined(fixture.foregroundRequests.at(-1), "parent request");
          const parentN = snapshotProviderPrefix("openai-responses", parentRequest);
          const transcript = () =>
            JSON.stringify(loadTranscriptEventsSync({ ...turn.scope, sessionId: turn.sessionId }));
          const before = transcript();

          for (let index = 0; index < 2; index += 1) {
            await expect(fixture.fork(turn, {})).resolves.toMatchObject({
              ok: true,
              result: { status: "settled" },
            });
          }
          expect(transcript()).toBe(before);
          const forkFirst = fixture.forkRequests.filter(
            (request) => !request.input?.some((item) => item.type === "function_call_output"),
          );
          expect(forkFirst).toHaveLength(2);
          const [forkA, forkB] = forkFirst.map((request) =>
            snapshotProviderPrefix("openai-responses", request),
          );
          if (!forkA || !forkB) {
            throw new Error("Both forks must reach the provider");
          }
          const runtimeContext = parentN.history.findIndex((item) =>
            item.includes("OpenClaw runtime context"),
          );
          const stableLength = runtimeContext === -1 ? parentN.history.length : runtimeContext;
          const anchoredLength = stableLength + 1;
          assertStableProviderPrefix(forkA, forkB, {
            label: "fork determinism",
            historyLength: anchoredLength,
          });

          await fixture.dashboardTurn(sessionKey);
          const parentNext = snapshotProviderPrefix(
            "openai-responses",
            fixture.foregroundRequests.at(-1),
          );
          assertStableProviderPrefix(parentN, parentNext, {
            label: "parent after fork",
            historyLength: stableLength,
          });

          assertStableProviderPrefix(parentN, forkA, {
            label: "fork extends parent",
            historyLength: stableLength,
          });
          const { input: _parentInput, ...parentFields } = parentRequest;
          const { input: _forkInput, ...forkFields } = expectDefined(forkFirst[0], "fork request");
          expect(forkFields).toEqual(parentFields);
        },
      );
    },
  );

  it(
    "stops a revoked plugin's fork before its next tool effect and skips settlement",
    { timeout: 150_000 },
    async () => {
      await withForkGateway(
        (config) => config,
        async (fixture) => {
          const turn = await fixture.dashboardTurn(
            `agent:main:dashboard:direct:fork-proof-revoke-${randomUUID()}`,
          );
          const started = createDeferred();
          const release = createDeferred();
          fixture.modelHold.current = { started, release: release.promise };
          await fixture.client.request("forkproof.start", {
            sessionKey: turn.sessionKey,
            through: { sessionId: turn.sessionId, entryId: turn.entryId },
          });
          await started.promise;
          const pending = fixture.proof.background;
          const registry = getActivePluginRegistry();
          const record = registry?.plugins.find((plugin) => plugin.id === "fork-proof");
          if (!registry || !record) {
            throw new Error("fork-proof plugin is not loaded");
          }
          revokePluginRecord(registry, record);
          release.resolve();
          await expect(pending).resolves.toMatchObject({
            ok: false,
            message: expect.stringContaining('Plugin "fork-proof" runtime is no longer active'),
          });
          expect(fixture.proof.toolCalls).toEqual([]);
          expect(fixture.proof.settled).toEqual([]);
          expect(fixture.forkRequests).toHaveLength(1);
        },
      );
    },
  );

  it(
    "keeps the turn's sender when someone else sends /status before the fork",
    { timeout: 150_000 },
    async () => {
      await withForkGateway(
        (config) => ({
          ...config,
          tools: { ...config.tools, toolsBySender: { "id:42": { deny: ["fork_proof_note"] } } },
        }),
        async (fixture) => {
          for (const compacted of [false, true]) {
            const sessionKey = `agent:main:telegram:direct:fork-status-${randomUUID()}`;
            const { sessionId, scope } = await fixture.channelTurn(sessionKey, "42");
            const append = async <T>(work: (session: SessionManager) => Promise<T>) =>
              work(await SessionManager.openAsync({ ...scope, sessionId }, fixture.workspaceDir));
            if (compacted) {
              await append(async (session) => {
                const kept = await session.appendCustomEntryAsync("test.kept", {});
                await session.appendCompactionAsync("Earlier work", kept, 100);
              });
            }
            await fixture.client.request("chat.send", {
              sessionKey,
              message: "/status",
              idempotencyKey: randomUUID(),
            });
            const stored = () => JSON.stringify(loadTranscriptEventsSync({ ...scope, sessionId }));
            await expect.poll(stored, { timeout: 30_000 }).toContain('"excludeFromContext":true');
            const notice = {
              role: "assistant",
              content: [{ type: "text", text: "Posted notice" }],
              api: "openclaw-transcript",
              provider: "openclaw",
              model: "delivery-mirror",
              stopReason: "stop",
              timestamp: Date.now(),
            };
            const entryId = await append((session) =>
              // SAFETY: fixtures follow the stored message shapes the transcript owner accepts.
              session.appendMessageAsync(notice as never),
            );
            const turn = {
              sessionKey,
              sessionId,
              entryId: expectDefined(entryId, "notice"),
              scope,
            };
            const result = await fixture.fork(turn, {});
            expect({ compacted, result }).toEqual({
              compacted,
              result: { ok: true, result: { status: "refused", reason: "tool_policy" } },
            });
          }
        },
      );
    },
  );

  it(
    "falls back for legacy turns, skips steering, and refuses a turn whose input is gone",
    { timeout: 150_000 },
    async () => {
      await withForkGateway(
        (config) => ({
          ...config,
          tools: {
            ...config.tools,
            exec: { host: "gateway", security: "full", ask: "off" },
            toolsBySender: { "id:42": { deny: ["fork_proof_note"] } },
          },
        }),
        async (fixture) => {
          const assistant = (text: string) => ({
            role: "assistant",
            content: [{ type: "text", text }],
            api: "openai-responses",
            provider: "mock-openai",
            model: "fork-proof",
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 2,
          });
          const storedTurn = async (
            messages: Array<Record<string, unknown>>,
            cutBefore?: object,
          ): Promise<Turn> => {
            const sessionKey = `agent:main:dashboard:direct:fork-proof-stored-${randomUUID()}`;
            await fixture.client.request("sessions.create", { key: sessionKey });
            const scope = {
              agentId: "main",
              sessionKey,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            };
            const sessionId = expectDefined(loadSessionEntry(scope)?.sessionId, "session id");
            const session = await SessionManager.openAsync(
              { ...scope, sessionId },
              fixture.workspaceDir,
            );
            let entryId: string | undefined;
            for (const message of messages) {
              if (message === cutBefore) {
                const kept = await session.appendCustomEntryAsync("test.kept", {});
                await session.appendCompactionAsync("Earlier work", kept, 100);
              }
              // SAFETY: fixtures follow the stored message shapes the transcript owner accepts.
              entryId = (await session.appendMessageAsync(message as never)) ?? entryId;
            }
            return { sessionKey, sessionId, entryId: expectDefined(entryId, "entry"), scope };
          };

          const legacy = await storedTurn([
            { role: "user", content: "Hello", timestamp: 1 },
            assistant("Hi"),
          ]);
          await expect(fixture.fork(legacy, {})).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });

          const mirrored = await storedTurn([
            { role: "user", content: "Hello", timestamp: 1 },
            assistant("Hi"),
            {
              ...assistant("Hi"),
              api: "openclaw-transcript",
              provider: "openclaw",
              model: "delivery-mirror",
              timestamp: 3,
            },
          ]);
          await expect(fixture.fork(mirrored, {})).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });
          expect(fixture.proof.settled.at(-1)).toMatchObject({ ok: true, error: undefined });

          const steered = await storedTurn([
            {
              role: "user",
              content: "Start",
              timestamp: 1,
              __openclaw: {
                senderIsOwner: false,
                requesterOrigin: { sessionKey: "agent:main:telegram:direct:x", senderId: "42" },
              },
            },
            assistant("Working"),
            {
              role: "user",
              content: "Also check this",
              timestamp: 3,
              __openclaw: {
                steerTargetRunId: "run-1",
                requesterOrigin: { sessionKey: "agent:main:telegram:direct:x", senderId: "7" },
              },
            },
            assistant("Done"),
          ]);
          await expect(fixture.fork(steered, {})).resolves.toEqual({
            ok: true,
            result: { status: "refused", reason: "tool_policy" },
          });

          const notice = {
            ...assistant("Posted notice"),
            api: "openclaw-transcript",
            provider: "openclaw",
            model: "delivery-mirror",
            timestamp: 3,
          };
          const writer = await connectGatewayClient({
            url: `ws://127.0.0.1:${fixture.port}`,
            token: fixture.token,
            scopes: ["operator.write"],
          });
          try {
            for (const cutBefore of [undefined, notice]) {
              const ask = (senderId: string) => {
                const requesterOrigin = { sessionKey: "agent:main:telegram:direct:x", senderId };
                const input = { role: "user", content: "Long task ".repeat(400), timestamp: 1 };
                return storedTurn(
                  [{ ...input, __openclaw: { requesterOrigin } }, assistant("Working"), notice],
                  cutBefore,
                );
              };
              const refused = { ok: true, result: { status: "refused", reason: "tool_policy" } };
              const settled = { ok: true, result: { status: "settled" } };
              await expect(fixture.fork(await ask("42"), {})).resolves.toEqual(refused);
              const allowed = await ask("7");
              await expect(fixture.fork(allowed, {})).resolves.toMatchObject(settled);
              expect(fixture.proof.settled.at(-1)).toMatchObject({ ok: true, error: undefined });
              const exec = { tools: ["exec"] };
              fixture.forkScript.calls = [{ name: "exec", args: { command: "echo OWNER_RAN" } }];
              await expect(fixture.fork(allowed, exec, writer)).resolves.toEqual(refused);
              await expect(fixture.fork(allowed, exec)).resolves.toMatchObject(settled);
              expect(fixture.proof.settled.at(-1)).toMatchObject({ ok: true, error: undefined });
              expect(fixture.forkToolOutputs()).toEqual([expect.stringContaining("OWNER_RAN")]);
              fixture.forkScript.calls = [];
            }
          } finally {
            await disconnectGatewayClient(writer);
          }

          const orphan = await storedTurn([assistant("Orphan reply")]);
          await expect(fixture.fork(orphan, {})).resolves.toMatchObject({
            ok: false,
            message: expect.stringContaining("no longer holds the input"),
          });
          await expect(fixture.fork(orphan, { tools: [] })).resolves.toMatchObject({
            ok: true,
            result: { status: "settled" },
          });
        },
      );
    },
  );
});
