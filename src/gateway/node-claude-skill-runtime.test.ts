import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import * as execApprovalRequests from "../agents/bash-tools.exec-approval-request.js";
import { buildPreparedCliRunContext } from "../agents/cli-runner.test-helpers.js";
import { executeNodeClaudeRun } from "../agents/cli-runner/execute-node-claude.js";
import { applyConfiguredClaudeCliRunPlacement } from "../agents/cli-runner/prepare-claude.js";
import { createSkillLibraryTool } from "../agents/tools/skill-library-tool.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { NODE_CLAUDE_SKILLS_CAPABILITY } from "../infra/node-claude-skill-protocol.js";
import { NODE_AGENT_CLI_CLAUDE_RUN_COMMAND } from "../infra/node-commands.js";
import { createNodeDuplexEndpoint } from "../infra/node-duplex-framing.js";
import { resolveNodeHostGatewayPlatformIdentity } from "../node-host/gateway-platform-identity.js";
import { decodeClaudeCliNodeRunParams } from "../node-host/invoke-agent-cli-claude-params.js";
import { runClaudeCliNodeCommand } from "../node-host/invoke-agent-cli-claude.js";
import type { NodeInvokeRequestPayload } from "../node-host/invoke-types.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  loadSkillLibrarySelection,
  seedSkillLibrarySelection,
} from "../skills/library/selection.js";
import { listSkillLibrary, readSkillLibrary, saveSkillLibrary } from "../skills/library/service.js";
import { buildSkillSnapshot } from "../skills/loading/workspace-skill-prompt.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { NodeRegistry, type NodeRegistryOptions } from "./node-registry.js";
import { decideTurnGrant } from "./operator-admission.js";
import {
  libraryAuthority,
  type SkillLibraryRequestOwner,
} from "./server-methods/skills-library.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { prepareGatewaySkillAuthoring } from "./skill-library-authoring.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

const fixtureLifetime = createFixtureLifetime();
const temps = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await fixtureLifetime.cleanup();
    vi.restoreAllMocks();
    for (const stateDir of temps.dirs) {
      await cleanupSessionStateForTest({ stateDir });
    }
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    cleanup();
  }),
);
const content =
  "---\nname: guide\ndescription: A pinned node procedure\n---\n# Guide\nRun scripts/check.sh and read references/data.bin.\n";
const remoteNote = "Remote macOS node available. ".repeat(160).trim();
const nodeConnection = { nodeId: "node-1", connId: "connection-1" };

async function fixture(
  source: string,
  options: {
    managed?: boolean;
    authoring?: boolean;
    capability?: boolean;
    resolveCurrentPairingState?: NodeRegistryOptions["resolveCurrentPairingState"];
    /** Place the run with tools.exec.claudeCliHost (or, when false, with no key) and store no binding. */
    claudeCliHostKey?: boolean;
  } = {},
) {
  const root = await fs.realpath(temps.make("node-skill-wire-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  setRuntimeConfigSnapshot({});
  const workspace = path.join(root, "project");
  await fs.mkdir(workspace);
  const executable = path.join(root, "claude.cjs");
  await fs.writeFile(executable, `#!${process.execPath}\n${source}\n`, { mode: 0o700 });
  const profile = ensureProfileForEmail("requester@example.test");
  const registry = new NodeRegistry({
    resolveCurrentPairingState: options.resolveCurrentPairingState,
  });
  const placements = createWorkerSessionPlacementStore();
  const gateway = {
    nodeRegistry: registry,
    getRuntimeConfig: () => ({}),
  } as GatewayRequestContext;
  gateway.workerSessionPlacementService = placements;
  const owner: SkillLibraryRequestOwner = {
    context: gateway,
    client: {
      authenticatedUserProfile: { profileId: profile.id },
      connect: { scopes: ["operator.read", "operator.write"] },
    } as SkillLibraryRequestOwner["client"],
  };
  const authority = libraryAuthority(owner);
  const saved = options.managed
    ? await saveSkillLibrary(authority, {
        slug: "guide",
        expectedRevision: null,
        content,
        files: [
          { path: "scripts/check.sh", content: "#!/bin/sh\nprintf pinned", executable: true },
          {
            path: "references/data.bin",
            content: Buffer.alloc(150_000, 129).toString("base64"),
            encoding: "base64",
          },
        ],
      })
    : undefined;
  const pins = await seedSkillLibrarySelection(authority);
  const sessionKey = "agent:main:node-skills";
  const sessionId = "node-skills";
  const unplaced = options.claudeCliHostKey !== undefined;
  const config: OpenClawConfig = options.claudeCliHostKey
    ? { tools: { exec: { claudeCliHost: "node" as const, node: "node-1" } } }
    : {};
  const stored: SessionEntry = { sessionId, updatedAt: 1, skillLibrarySelections: pins };
  const entry = {
    ...stored,
    execHost: "node" as const,
    execNode: "node-1",
    ...(unplaced ? {} : { execCwd: workspace }),
  };
  await upsertSessionEntryCore({ agentId: "main", sessionKey }, unplaced ? stored : entry);
  const runId = "node-skill-turn";
  const claim = await placements.claimTurn({
    agentId: "main",
    sessionKey,
    sessionId,
    owner: { kind: "local" },
    claimId: "node-skill-claim",
    runId,
  });
  const admission = prepareSystemAgentRunAdmission({}, runId, "main", "test");
  const admitted = await admission.admit("plugin-harness");
  const capability = options.authoring
    ? await prepareGatewaySkillAuthoring(
        owner,
        sessionKey,
        decideTurnGrant(owner.client?.connect.scopes ?? []),
      )
    : undefined;
  capability?.bind(admitted);
  const snapshot = options.managed
    ? {
        ...(await buildSkillSnapshot(workspace, {
          entries: loadSkillLibrarySelection(pins),
          config: { skills: { limits: { maxSkillsPromptChars: 80_000 } } },
          eligibility: {
            remote: {
              platforms: ["darwin"],
              hasBin: () => false,
              hasAnyBin: () => false,
              note: remoteNote,
            },
          },
        })),
        librarySelections: pins,
      }
    : undefined;
  const context = buildPreparedCliRunContext({
    workspaceDir: workspace,
    sessionKey,
    sessionId,
    // Without the key, the run is placed as before while the stored session is not.
    sessionEntry: options.claudeCliHostKey
      ? applyConfiguredClaudeCliRunPlacement({ config, sessionKey, provider: "claude-cli" }, stored)
      : entry,
    config,
    runId,
    agentId: "main",
    skillsSnapshot: snapshot,
    timeoutMs: 10_000,
  });
  // Use the real admission/capability; the factory only supplies irrelevant CLI defaults.
  context.params.admittedRunContext = admitted;
  context.params.skillLibraryAuthoring = capability;
  context.nodeSkillWorkshop = capability ? createSkillLibraryTool(capability) : undefined;
  const controller = new AbortController();
  const tasks: Promise<void>[] = [];
  let endpoint: ReturnType<typeof createNodeDuplexEndpoint> | undefined;
  let currentFrame: NodeInvokeRequestPayload | undefined;
  let wireBytes = 0;
  const requests: unknown[] = [];
  const finish = (
    id: string,
    outcome: { ok: boolean; payload?: unknown; error?: { message: string } },
  ) => registry.handleInvokeResult({ id, ...nodeConnection, ...outcome });
  const progress = (chunk: string, seq: number) =>
    registry.handleInvokeProgress({
      invokeId: currentFrame!.id,
      ...nodeConnection,
      chunk,
      seq,
    });
  const nodeClient = {
    async request<T>(_method: string, params?: unknown): Promise<T> {
      const value = params as { chunk: string; seq: number };
      progress(value.chunk, value.seq);
      return {} as T;
    },
  };
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send(raw: string) {
      wireBytes = Math.max(wireBytes, Buffer.byteLength(raw));
      const event = JSON.parse(raw) as {
        event: string;
        payload: NodeInvokeRequestPayload & { payloadJSON: string };
      };
      if (event.event === "node.invoke.input") {
        endpoint!.receive(event.payload.payloadJSON);
        return;
      }
      if (event.event === "node.invoke.cancel") {
        controller.abort();
        return;
      }
      if (event.event !== "node.invoke.request") {
        return;
      }
      currentFrame = event.payload;
      requests.push(JSON.parse(currentFrame.paramsJSON!));
      const task = Promise.resolve().then(async () => {
        const frame = currentFrame!;
        const request = await decodeClaudeCliNodeRunParams(frame.paramsJSON);
        let seq = 0;
        endpoint = createNodeDuplexEndpoint({
          sendFrame: (payload) => {
            const text = JSON.stringify(payload);
            expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
            progress(text, seq++);
          },
        });
        const io: OpenClawPluginNodeHostCommandIo = {
          signal: controller.signal,
          emitChunk: async () => {
            throw new Error("unexpected raw duplex output");
          },
          onInput: () => {
            throw new Error("unexpected unframed input");
          },
          frames: {
            send: (bytes) => endpoint!.send(bytes),
            onMessage: (listener) => {
              const unsubscribe = endpoint!.onMessage(listener);
              void endpoint!.sendReady();
              return unsubscribe;
            },
          },
        };
        try {
          const result = await runClaudeCliNodeCommand({
            client: nodeClient,
            frame,
            request,
            argv: [executable, ...request.argv],
            cwd: workspace,
            env: process.env as Record<string, string>,
            timeoutMs: 10_000,
            signal: controller.signal,
            skillIo: request.skillRuntime ? io : undefined,
          });
          finish(frame.id, {
            ok: true,
            payload: {
              exitCode: result.exitCode,
              stderrTail: result.stderr,
              truncated: result.truncated,
            },
          });
        } catch (error) {
          finish(frame.id, { ok: false, error: { message: String(error) } });
        }
      });
      tasks.push(task);
    },
  };
  registry.register(
    {
      connId: "connection-1",
      socket,
      connect: {
        client: {
          id: "node-host",
          mode: "node",
          version: "test",
          ...resolveNodeHostGatewayPlatformIdentity(process.platform),
        },
        device: { id: "node-1" },
        caps: options.capability === false ? [] : [NODE_CLAUDE_SKILLS_CAPABILITY],
        commands: [NODE_AGENT_CLI_CLAUDE_RUN_COMMAND],
      },
    } as GatewayWsClient,
    { pairingIdentity: "node-1", pairingGeneration: "generation-1" },
  );
  vi.spyOn(execApprovalRequests, "registerExecApprovalRequestForHostOrThrow").mockRejectedValue(
    new Error("unexpected approval"),
  );
  vi.spyOn(execApprovalRequests, "resolveRegisteredExecApprovalDecision").mockRejectedValue(
    new Error("unexpected approval"),
  );
  let output = "";
  const execute = (stdin = "hello") =>
    withPluginRuntimeGatewayContextResolver(
      () => gateway,
      () =>
        executeNodeClaudeRun({
          context,
          nodePlacement: { nodeId: "node-1", cwd: workspace },
          executionArgs: ["-p"],
          stdinPayload: stdin,
          noOutputTimeoutMs: 5_000,
          consumeStdout: (text) => {
            output += text;
          },
          consumeStderr: () => {},
        }),
    );
  return {
    saved,
    pins,
    authority,
    context,
    workspace,
    placements,
    claim,
    admission,
    requests,
    registry,
    execute,
    output: () => output,
    maxWireBytes: () => wireBytes,
    completeInvocation() {
      finish(currentFrame!.id, {
        ok: true,
        payload: { exitCode: 0, stderrTail: "", truncated: false },
      });
    },
    async [Symbol.asyncDispose]() {
      admission.close();
      controller.abort();
      registry.unregister("connection-1");
      endpoint?.close();
      await Promise.all(tasks);
    },
  };
}

it("serializes pinned resources, rewrites references, executes support bytes, and removes node artifacts", async ({
  signal,
}) =>
  fixtureLifetime.run(async () => {
    const f = await fixture(
      `
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process'), crypto = require('node:crypto');
let input = ''; process.stdin.on('data', b => input += b); process.stdin.on('end', () => {
 const promptPath = process.argv[process.argv.indexOf('--append-system-prompt-file') + 1];
 const prompt = fs.readFileSync(promptPath, 'utf8');
 const skillPath = prompt.split('<location>')[1].split('</location>')[0];
 const dir = path.dirname(skillPath), script = path.join(dir, 'scripts/check.sh');
 console.log(JSON.stringify({ type:'result', skillPath, prompt, input, readRoot:process.argv[process.argv.indexOf('--add-dir')+1], instruction:fs.readFileSync(skillPath,'utf8'), hash:crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,'references/data.bin'))).digest('hex'), mode:fs.statSync(script).mode & 511, executed:cp.execFileSync(script,{encoding:'utf8'}) }));
});`,
      { managed: true },
    );
    const artifactRemoval = createDeferredCore();
    const removedPaths = new Set<string>();
    let artifactRoot: string | undefined;
    const remove = fs.rm.bind(fs);
    const removalObserver = vi.spyOn(fs, "rm").mockImplementation((target, options) =>
      fixtureLifetime.track(
        (async () => {
          await remove(target, options);
          const removedPath = String(target);
          removedPaths.add(removedPath);
          if (removedPath === artifactRoot) {
            artifactRemoval.resolve();
          }
        })(),
      ),
    );
    try {
      const selected = f.context.params.skillsSnapshot!.resolvedSkills![0]!;
      await saveSkillLibrary(f.authority, {
        skillId: f.saved!.entry.skillId,
        slug: "guide",
        expectedRevision: f.saved!.entry.revision,
        content: content + "Changed later.\n",
      });
      const result = await f.execute(
        `Read ${selected.filePath}; run ${selected.baseDir}/scripts/check.sh`,
      );
      expect(result.result.exitCode).toBe(0);
      const actual = JSON.parse(f.output()) as Record<
        "skillPath" | "prompt" | "input" | "instruction" | "readRoot" | "hash" | "executed",
        string
      > & { mode: number };
      expect(actual).toMatchObject({
        instruction: content,
        executed: "pinned",
        mode: 0o500,
        hash: createHash("sha256").update(Buffer.alloc(150_000, 129)).digest("hex"),
      });
      expect(actual.prompt.match(/<available_skills>/g)).toHaveLength(1);
      expect(actual.prompt).toContain(f.pins[0]!.name);
      expect(actual.prompt).toContain(remoteNote);
      expect(actual.input).toContain(actual.skillPath);
      expect(actual.input).not.toContain(selected.baseDir);
      expect(actual.skillPath.startsWith(f.workspace)).toBe(false);
      expect(actual.skillPath.startsWith(`${actual.readRoot}${path.sep}`)).toBe(true);
      expect(f.requests[0]).toMatchObject({ skillRuntime: true });
      expect(JSON.stringify(f.requests)).not.toContain("files");
      expect(f.maxWireBytes()).toBeLessThan(16 * 1024);
      // The result can precede descendant extinction and its artifact-removal continuation.
      artifactRoot = actual.readRoot;
      if (removedPaths.has(artifactRoot)) {
        artifactRemoval.resolve();
      }
      await withinTest(artifactRemoval.promise, signal);
      expect(await fs.stat(actual.skillPath).catch(() => undefined)).toBeUndefined();
      expect(await fs.readdir(f.workspace)).toEqual([]);
    } finally {
      await fixtureLifetime.verifyCleanup(async () => {
        try {
          await f[Symbol.asyncDispose]();
        } finally {
          removalObserver.mockRestore();
        }
      });
    }
  }));

it("keeps the original request and raw progress for turns without managed skills or authoring", async () => {
  await using f = await fixture(
    "let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',result:s,args:process.argv.slice(2)})));",
  );
  const executed = await f.execute();
  expect(executed.result.exitCode, executed.result.stderr).toBe(0);
  expect(f.requests[0]).not.toHaveProperty("skillRuntime");
  expect(JSON.parse(f.output())).toEqual({ type: "result", result: "hello", args: ["-p"] });
});

it("requires the additive node capability before dispatching a selected bundle", async () => {
  await using f = await fixture("process.exit(99)", { managed: true, capability: false });
  await expect(f.execute()).rejects.toThrow("Upgrade OpenClaw on the paired node");
  expect(f.requests).toEqual([]);
});

const authorScript = `
const fs=require('node:fs'); const config=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config')+1],'utf8'));
async function call(method,params,id){const r=await fetch(config.mcpServers.openclaw.url,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id,method,params})});return r.json();}
(async()=>{await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'synthetic-claude',version:'1'}},1);
 const listed=await call('tools/list',{},2);
 const created=await call('tools/call',{name:'skill_library',arguments:{action:'create',name:'node-created',proposal_content:${JSON.stringify(content)},files:[{path:'scripts/task.sh',content:'#!/bin/sh\\nprintf owned',executable:true}]}},3);
 const receipt=JSON.parse(created.result.content[0].text);
 const updated=await call('tools/call',{name:'skill_library',arguments:{action:'update',skill_id:receipt.entry.skillId,expected_revision:receipt.entry.revision,name:'node-created',proposal_content:${JSON.stringify(content + "Updated on node.\n")}}},4);
 console.log(JSON.stringify({type:'result',listed,created,updated}));
})().catch(e=>{console.error(String(e));process.exitCode=1;});`;

it("compares a session placed by tools.exec.claudeCliHost with that placement, not a stored binding", async () => {
  await using f = await fixture(authorScript, { authoring: true, claudeCliHostKey: true });
  expect(f.context.params.sessionEntry).toMatchObject({ execHost: "node", execNode: "node-1" });
  expect((await f.execute()).result.exitCode).toBe(0);
  expect((await listSkillLibrary(f.authority)).entries).toHaveLength(1);
});

it("still refuses a node run for an unbound stored session when no key places it", async () => {
  await using f = await fixture(authorScript, { authoring: true, claudeCliHostKey: false });
  await expect(f.execute()).rejects.toThrow(
    "Paired-node skill assignment or run changed. Retry from a fresh turn.",
  );
  expect(f.requests).toEqual([]);
});

it("authors through the node MCP proxy using the actual host capability without a preselected skill", async () => {
  await using f = await fixture(authorScript, { authoring: true });
  expect((await f.execute()).result.exitCode).toBe(0);
  const tools = JSON.parse(f.output()).listed.result.tools;
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({ name: "skill_library" });
  const entries = (await listSkillLibrary(f.authority)).entries;
  expect(entries).toHaveLength(1);
  const published = await readSkillLibrary(f.authority, entries[0]!.skillId);
  expect(published.content).toBe(content + "Updated on node.\n");
  expect(published.files[0]).toMatchObject({ path: "scripts/task.sh", executable: true });
  expect(
    Buffer.from(published.files[0]!.content, published.files[0]!.encoding ?? "utf8").toString(),
  ).toBe("#!/bin/sh\nprintf owned");
  expect(f.context.params.skillsSnapshot).toBeUndefined();
  expect(JSON.stringify(f.requests)).not.toContain(f.authority.profileId);
});

it.each(["run-close", "claim-loss", "disconnect", "completion", "assignment-change"] as const)(
  "rejects publication after awaited file work when %s wins",
  async (failure) => {
    const f = await fixture(authorScript, { authoring: true });
    const publishing = createDeferredCore();
    const resume = createDeferredCore();
    const rename = fs.rename.bind(fs);
    const blocked = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from).includes(".staging-")) {
        publishing.resolve();
        await resume.promise;
      }
      return rename(from, to);
    });
    let running: ReturnType<typeof f.execute> | undefined;
    try {
      running = f.execute();
      void running.catch(() => {});
      await awaitGateBeforeSettlement(
        publishing.promise,
        running,
        "Node turn ended before the publication boundary",
      );
      await {
        "run-close": () => f.admission.close(),
        "claim-loss": () => f.placements.releaseTurn(f.claim),
        disconnect: () => f.registry.unregister("connection-1"),
        completion: () => f.completeInvocation(),
        "assignment-change": () =>
          upsertSessionEntryCore(
            { agentId: "main", sessionKey: f.context.params.sessionKey! },
            { ...f.context.params.sessionEntry!, execNode: "replacement-node" },
          ),
      }[failure]();
      resume.resolve();
      await running.catch(() => undefined);
      expect((await listSkillLibrary(f.authority)).entries).toEqual([]);
    } finally {
      resume.resolve();
      await running?.catch(() => undefined);
      await f[Symbol.asyncDispose]();
      blocked.mockRestore();
    }
  },
);
