import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
  writeNativeCompletion,
} from "./native-provider-proof-fixture.js";
import {
  connectWireClient,
  createPairedNodeWorkerHost,
  startPairedNodeWorkerGateway,
  wireMessageText,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
const CASES = ["recovery", "tool", "image"] as const;
type Case = (typeof CASES)[number];
type Side = "local" | "paired";
type ProviderMessage = { role: string; content?: unknown };
type ChatMessage = { role?: string; content?: unknown };

const text = (content: unknown) =>
  typeof content === "string" ? content : wireMessageText({ content });
const hasImage = (content: unknown) =>
  Array.isArray(content) &&
  content.some(
    (part) =>
      typeof part === "object" &&
      part !== null &&
      (part as { type?: unknown }).type === "image_url",
  );

// One scripted provider serves both hosts, so each sees identical model output.
function scriptedProvider() {
  const recoveryPrefixes = new Map<string, ProviderMessage[]>();
  const requests: Array<{ id: string; step: string }> = [];
  const errors: unknown[] = [];
  const server = createNativeProvider(
    async (request, response, raw) => {
      const body = JSON.parse(raw) as { messages?: ProviderMessage[]; tools?: unknown[] };
      const messages = body.messages ?? [];
      const userIndex = messages.findLastIndex(
        (m) => m.role === "user" && /RUNNER-PARITY case=/u.test(text(m.content)),
      );
      const match = /RUNNER-PARITY case=([a-z]+) id=([a-z]+-[a-z]+)\./u.exec(
        text(messages[userIndex]?.content),
      );
      if (request.url !== "/v1/chat/completions" || !match || !body.tools?.length) {
        response.writeHead(400).end("unexpected request");
        return;
      }
      const [, kase, id] = match as unknown as [string, Case, string];
      const toolResults = messages
        .slice(userIndex + 1)
        .filter((m) => m.role === "tool")
        .map((m) => text(m.content).trim());
      const reply = (content: string) =>
        writeNativeCompletion(response, `rp-${requests.length}`, modelId!, content);
      if (kase === "image") {
        const seen = hasImage(messages[userIndex]?.content);
        requests.push({ id, step: `image:${seen}` });
        return reply(`IMAGE-SEEN=${seen}`);
      }
      const recovering = kase === "recovery";
      if (recovering && toolResults.length === 20) {
        const redirected =
          messages
            .slice(userIndex + 1)
            .filter((m) => m.role !== "tool" && text(m.content).includes("different approach"))
            .length === 1;
        requests.push({ id, step: "recovery:20:" + redirected });
        if (!redirected) {
          return reply("NO GUIDANCE");
        }
        recoveryPrefixes.set(id, messages);
        return writeNativeCompletion(
          response,
          "rp-" + requests.length,
          modelId!,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call-" + id + "-fresh",
                type: "function",
                function: {
                  name: "exec",
                  arguments: JSON.stringify({ command: "cat repeated.txt" }),
                },
              },
            ],
          },
          "tool_calls",
        );
      }
      if (recovering && toolResults.length > 20) {
        const prefix = recoveryPrefixes.get(id);
        const stable =
          prefix && JSON.stringify(messages.slice(0, prefix.length)) === JSON.stringify(prefix);
        const observed = toolResults.at(-1) === "x".repeat(19);
        requests.push({ id, step: "fresh:" + observed + ":" + stable });
        return reply(stable && observed ? "RECOVERED" : "INVALID CONTINUATION");
      }
      if (recovering || toolResults.length === 0) {
        const count = recovering && toolResults.length === 0 ? 19 : 1;
        requests.push({ id, step: recovering ? `repeat:${count}` : "exec" });
        return writeNativeCompletion(
          response,
          `rp-${requests.length}`,
          modelId!,
          {
            role: "assistant",
            tool_calls: Array.from({ length: count }, (_, index) => ({
              index,
              id: `call-${id}-${toolResults.length + index}`,
              type: "function",
              function: {
                name: "exec",
                arguments: JSON.stringify({
                  command: recovering
                    ? "printf x >> repeated.txt"
                    : "printf 'RUNNER-TOOL-OUT\\n' | tee out.txt",
                }),
              },
            })),
          },
          "tool_calls",
        );
      }
      requests.push({ id, step: `final:${toolResults.join("|")}` });
      return reply(`FINAL ${toolResults.join("|")}`);
    },
    (error, response) => {
      errors.push(error);
      response.destroy();
    },
  );
  return { server, requests, errors };
}

it.skipIf(process.platform === "win32").for([false, true])(
  "runs a paired device session with the same results as local (recovery=%s)",
  { timeout: PROOF_TIMEOUT_MS * 3 },
  async (recovery, context) => {
    const owner = createQaGatewayChild();
    const provider = scriptedProvider();
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("runner-parity-");
        const baseUrl = await listenNativeProvider(provider.server);
        const workspaceDir = path.join(root, "local");
        const folder = path.join(root, "paired");
        await mkdir(workspaceDir, { recursive: true });
        await mkdir(folder, { recursive: true });
        const providerConfig = {
          apiKey: "synthetic-runner-parity-key",
          api: "openai-completions" as const,
          baseUrl,
          models: [nativeModel(modelId!, { input: ["text", "image"] })],
        };
        const gateway = await startPairedNodeWorkerGateway({
          owner,
          workspaceDir,
          providerBaseUrl: baseUrl.replace(/\/v1$/u, ""),
          fullAccess: true,
          command: {
            executablePath: process.execPath,
            argsPrefix: [path.resolve("dist/index.js")],
            tempParentDir: root,
          },
          mutateConfig: (config) => ({
            ...config,
            ...(recovery
              ? { tools: { ...config.tools, loopDetection: { recoveryAttempts: 1 } } }
              : {}),
            models: {
              ...config.models,
              providers: { ...config.models?.providers, [providerId!]: providerConfig },
            },
          }),
        });
        const connect = () => connectWireClient({ gateway, role: "operator", identity: null });
        operator = await connect();
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 1,
          deviceFolders: [folder],
        });

        const keyFor = (side: Side) => `agent:qa:dashboard:runner-${side}`;
        const visible = async (side: Side) =>
          (
            await operator!.request<{ messages: ChatMessage[] }>("chat.history", {
              sessionKey: keyFor(side),
            })
          ).messages
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => `${m.role}: ${text(m.content).replaceAll(side, "<side>")}`);
        const steps = (side: Side) =>
          provider.requests.filter((r) => r.id.startsWith(`${side}-`)).map((r) => r.step);

        for (const side of ["local", "paired"] as const) {
          const key = keyFor(side);
          await operator.request("sessions.create", {
            key,
            agentId: "qa",
            ...(side === "paired"
              ? { deviceFolder: { deviceId: node.identity.deviceId, path: folder } }
              : {}),
          });
          if (side === "paired") {
            const dispatched = await operator.request<{ placement: { state: string } }>(
              "sessions.dispatch",
              { key, deviceId: node.identity.deviceId },
              { timeoutMs: PROOF_TIMEOUT_MS },
            );
            expect(dispatched.placement.state).toBe("active");
          }
          for (const kase of CASES) {
            const id = `${side}-${kase}`;
            const started = await operator.request<{ runId: string }>("chat.send", {
              sessionKey: key,
              message: `RUNNER-PARITY case=${kase} id=${id}.`,
              deliver: false,
              idempotencyKey: id,
              ...(kase === "image"
                ? {
                    attachments: [
                      {
                        type: "image",
                        mimeType: "image/png",
                        fileName: "dot.png",
                        content: TINY_PNG_BASE64,
                      },
                    ],
                  }
                : {}),
            });
            let result: { status?: string };
            do {
              result = await operator.request<{ status?: string }>(
                "agent.wait",
                { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
                { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
              );
            } while (result.status === "pending");
            if (kase === "recovery" && !recovery) {
              expect
                .soft((await visible(side)).at(-1), id)
                .toContain("same arguments 20 times in a row");
            } else {
              expect.soft(result.status, id).toBe("ok");
            }
          }
        }

        const before = { local: await visible("local"), paired: await visible("paired") };
        expect.soft(before.local.at(-3)).toBe("assistant: FINAL RUNNER-TOOL-OUT");
        expect.soft(before.local.at(-1)).toBe("assistant: IMAGE-SEEN=true");
        expect.soft(before.paired, "paired history matches local").toEqual(before.local);
        expect
          .soft(steps("paired"), "paired provider sequence matches local")
          .toEqual(steps("local"));
        expect(steps("local")).toEqual([
          "repeat:19",
          "repeat:1",
          ...(recovery ? ["recovery:20:true", "fresh:true:true"] : []),
          "exec",
          "final:RUNNER-TOOL-OUT",
          "image:true",
        ]);
        if (recovery) {
          expect(before.paired).toContain("assistant: RECOVERED");
        }
        expect(before.paired.join("\n")).not.toContain("different approach");
        for (const dir of [workspaceDir, folder]) {
          expect(await readFile(path.join(dir, "repeated.txt"), "utf8")).toBe("x".repeat(19));
        }
        // Each side's tool ran in its own workspace: the paired one on the node's folder.
        expect(await readFile(path.join(workspaceDir, "out.txt"), "utf8")).toBe(
          "RUNNER-TOOL-OUT\n",
        );
        expect(await readFile(path.join(folder, "out.txt"), "utf8")).toBe("RUNNER-TOOL-OUT\n");

        // A fresh operator and a reconnected node replay nothing and keep both histories.
        const requestCount = provider.requests.length;
        await operator.stopAndWait({ timeoutMs: 2_000 });
        operator = await connect();
        await node.disconnect();
        await node.connect({ operator });
        expect.soft(await visible("paired"), "paired after reload").toEqual(before.paired);
        expect.soft(await visible("local"), "local after reload").toEqual(before.local);
        expect(provider.requests).toHaveLength(requestCount);
        expect(provider.errors).toEqual([]);
      },
      async () => {
        await node?.stop();
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2_000 });
      },
      () => stopQaGatewayFixture(owner),
      () => closeNativeProvider(provider.server),
    );
  },
);

const runFile = promisify(execFile);
// A placement row written by an older release keeps execution_mode worker-turn. The
// Gateway start moves it to remote-exec, so the next turn behaves like a local session
// and Doctor has nothing left to change.
it.skipIf(process.platform === "win32")(
  "migrates a stored worker-turn placement at Gateway start and then runs it like local",
  async (context) => {
    const owner = createQaGatewayChild();
    const provider = scriptedProvider();
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("runner-upgrade-");
        const baseUrl = await listenNativeProvider(provider.server);
        const workspaceDir = path.join(root, "local");
        const folder = path.join(root, "paired");
        await mkdir(workspaceDir, { recursive: true });
        await mkdir(folder, { recursive: true });
        const providerConfig = {
          apiKey: "synthetic-runner-upgrade-key",
          api: "openai-completions" as const,
          baseUrl,
          models: [nativeModel(modelId!, { input: ["text", "image"] })],
        };
        const cli = [path.resolve("dist/index.js")];
        const gateway = await startPairedNodeWorkerGateway({
          owner,
          workspaceDir,
          providerBaseUrl: baseUrl.replace(/\/v1$/u, ""),
          fullAccess: true,
          command: { executablePath: process.execPath, argsPrefix: cli, tempParentDir: root },
          mutateConfig: (config) => ({
            ...config,
            models: {
              ...config.models,
              providers: { ...config.models?.providers, [providerId!]: providerConfig },
            },
          }),
        });
        const connect = () => connectWireClient({ gateway, role: "operator", identity: null });
        operator = await connect();
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 1,
          deviceFolders: [folder],
        });
        const paired = "agent:qa:dashboard:runner-upgrade-paired";
        const local = "agent:qa:dashboard:runner-upgrade-local";
        const send = async (key: string, id: string) => {
          const started = await operator!.request<{ runId: string }>("chat.send", {
            sessionKey: key,
            message: `RUNNER-PARITY case=tool id=${id}.`,
            deliver: false,
            idempotencyKey: id,
          });
          return await operator!.request<{ status?: string; error?: unknown }>(
            "agent.wait",
            { runId: started.runId, timeoutMs: PROOF_TIMEOUT_MS },
            { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
          );
        };
        const visible = async (key: string, side: string) =>
          (
            await operator!.request<{ messages: ChatMessage[] }>("chat.history", {
              sessionKey: key,
            })
          ).messages
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => `${m.role}: ${text(m.content).replaceAll(side, "<side>")}`);
        const modeOf = (stateDir: string) => {
          const db = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
          try {
            return db
              .prepare(
                `SELECT p.execution_mode AS mode, p.turn_claim_owner AS claim,
                  json_extract(e.profile_snapshot_json, '$.executionMode') AS environment
                FROM worker_session_placements AS p
                LEFT JOIN worker_environments AS e ON e.environment_id = p.environment_id
                WHERE p.session_key = ?`,
              )
              .get(paired) as { mode: string | null; claim: string | null; environment: unknown };
          } finally {
            db.close();
          }
        };
        const doctor = async (env: NodeJS.ProcessEnv) =>
          await runFile(
            process.execPath,
            [...cli, "doctor", "--fix", "--yes", "--non-interactive"],
            { env, timeout: 120_000 },
          );
        const reconnect = async () => {
          await operator!.stopAndWait({ timeoutMs: 2_000 });
          operator = await connect();
          await node!.disconnect();
          await node!.connect({ operator: operator! });
        };

        await operator.request("sessions.create", { key: local, agentId: "qa" });
        await operator.request("sessions.create", {
          key: paired,
          agentId: "qa",
          deviceFolder: { deviceId: node.identity.deviceId, path: folder },
        });
        const dispatched = await operator.request<{ placement: { state: string } }>(
          "sessions.dispatch",
          { key: paired, deviceId: node.identity.deviceId },
          { timeoutMs: PROOF_TIMEOUT_MS },
        );
        expect(dispatched.placement.state).toBe("active");

        // Store the row the way an older release wrote it.
        await gateway.restartAfterStateMutation(async ({ stateDir }) => {
          expect(modeOf(stateDir)).toMatchObject({ mode: "remote-exec", claim: null });
          const db = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
          try {
            db.prepare(
              "UPDATE worker_session_placements SET execution_mode = 'worker-turn' WHERE session_key = ?",
            ).run(paired);
            db.prepare(
              `UPDATE worker_environments
                SET profile_snapshot_json = json_set(profile_snapshot_json, '$.executionMode', 'worker-turn')
                WHERE environment_id = (SELECT environment_id FROM worker_session_placements WHERE session_key = ?)`,
            ).run(paired);
          } finally {
            db.close();
          }
        });
        await reconnect();
        expect((await send(local, "local-after")).status).toBe("ok");
        expect((await send(paired, "paired-after")).status).toBe("ok");
        const steps = (id: string) =>
          provider.requests.filter((r) => r.id === id).map((r) => r.step);
        expect(steps("paired-after")).toEqual(steps("local-after"));
        expect(steps("local-after")).toEqual(["exec", "final:RUNNER-TOOL-OUT"]);
        expect((await visible(paired, "paired")).slice(-2)).toEqual(
          (await visible(local, "local")).slice(-2),
        );
        expect(await readFile(path.join(folder, "out.txt"), "utf8")).toBe("RUNNER-TOOL-OUT\n");
        await gateway.restartAfterStateMutation(async ({ stateDir, runtimeEnv }) => {
          const migrated = { mode: "remote-exec", claim: null, environment: "remote-exec" };
          expect(modeOf(stateDir)).toEqual(migrated);
          await doctor(runtimeEnv);
          expect(modeOf(stateDir)).toEqual(migrated);
        });
        expect(provider.errors).toEqual([]);
      },
      async () => {
        await node?.stop();
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2_000 });
      },
      () => stopQaGatewayFixture(owner),
      () => closeNativeProvider(provider.server),
    );
  },
  PROOF_TIMEOUT_MS * 4,
);
