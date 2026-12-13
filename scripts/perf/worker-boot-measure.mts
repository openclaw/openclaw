// Built-worker startup through real WebSocket hello and turn admission, without provider work.
// node --import ./scripts/tsx.mjs scripts/perf/worker-boot-measure.mts <output-root> <bundle> [bundle...]
// --rtt-ms 170 adds a TCP proxy with one RTT of dial latency and RTT/2 in each direction.
// --tls adds a pinned self-signed TLS hop (requires openssl); neither mode models DNS or loss.
// --workspace <fixed checkout> uses the same read-only workspace for all samples; default is empty.
// --fs-counts records JS filesystem calls in a separate instrumented pass (not kernel syscalls).
// --node-preconnect compares direct dialing with node relay preparation (run with --expose-gc).
// --launch-lead-ms 286 models the measured anchor-to-worker gap in both arms (not worker prestart).
// --realistic delivers 52 bundled skills and core tools; pads hello to the measured 323 KB.
// --inference continues through the first model request with a synthetic response.
// --samples 20 repeats warm-process samples; --github-checkout present|missing adds a private
// synthetic GitHub identity, with its admitted URL redirected to a local prepared Git repository.
// --github-fetch-ms 554 replays recorded network latency before the local upload-pack starts.
// Accept lower median/p95 admission-to-inference latency, with identical input and request counts.
// Five interleaved fresh processes per bundle after priming. Add --profile for a separate CPU pass.
// Profiling adds a 5 ms preconnect marker for sample attribution; normal timing excludes it.
// Accept lower median/p95 entry-to-admission and CPU, preserving the admission request bytes.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delayLaunch } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { WebSocketServer } from "ws";
import {
  WORKER_PROTOCOL_FEATURES,
  WORKER_PUBLIC_INGRESS_PATH,
  WORKER_RPC_SET_VERSION,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { projectAgentToolDefinition } from "../../src/agents/prepared-tool-definition.js";
import { quoteCliArg } from "../../src/cli/quote-cli-arg.js";
import {
  GATEWAY_PER_MESSAGE_DEFLATE,
  installGatewayDeflateCodec,
} from "../../src/gateway/server/ws-compression.js";
import { openNodeWorkerGatewayProxy } from "../../src/node-host/node-worker-gateway-proxy.js";
import { createWorkerPlacementTools } from "../../src/worker/worker-placement-tools.js";

const args = process.argv.slice(2);
const samplesIndex = args.indexOf("--samples");
const samples = samplesIndex < 0 ? 5 : Number(args[samplesIndex + 1]);
assert(Number.isSafeInteger(samples) && samples > 0);
if (samplesIndex >= 0) {
  args.splice(samplesIndex, 2);
}
const githubIndex = args.indexOf("--github-checkout");
const githubCheckout = githubIndex < 0 ? undefined : args[githubIndex + 1];
assert(githubIndex < 0 || githubCheckout === "present" || githubCheckout === "missing");
if (githubIndex >= 0) {
  args.splice(githubIndex, 2);
}
const githubFetchIndex = args.indexOf("--github-fetch-ms");
const githubFetchMs = githubFetchIndex < 0 ? 0 : Number(args[githubFetchIndex + 1]);
assert(Number.isFinite(githubFetchMs) && githubFetchMs >= 0);
assert(githubCheckout || githubFetchMs === 0, "Fetch latency requires --github-checkout");
if (githubFetchIndex >= 0) {
  args.splice(githubFetchIndex, 2);
}
const nodePreconnect = args.includes("--node-preconnect");
assert(!nodePreconnect || globalThis.gc, "Run node relay measurements with --expose-gc");
const leadIndex = args.indexOf("--launch-lead-ms");
const launchLeadMs = leadIndex < 0 ? 0 : Number(args[leadIndex + 1]);
assert(Number.isFinite(launchLeadMs) && launchLeadMs >= 0);
if (leadIndex >= 0) {
  args.splice(leadIndex, 2);
}
const realistic = args.includes("--realistic");
const inference = args.includes("--inference");
const tls = args.includes("--tls");
const rttIndex = args.indexOf("--rtt-ms");
const rttMs = rttIndex < 0 ? 0 : Number(args[rttIndex + 1]);
assert(Number.isFinite(rttMs) && rttMs >= 0, "Pass --rtt-ms <nonnegative milliseconds>");
if (rttIndex >= 0) {
  args.splice(rttIndex, 2);
}
const profile = args.includes("--profile");
const countFs = args.includes("--fs-counts");
assert(!(profile && countFs), "Run CPU profiles and filesystem counts separately");
const workspaceIndex = args.indexOf("--workspace");
let workspace = workspaceIndex < 0 ? undefined : path.resolve(args[workspaceIndex + 1]!);
if (workspaceIndex >= 0) {
  assert(args[workspaceIndex + 1], "Pass --workspace <checkout>");
  args.splice(workspaceIndex, 2);
}
const [output, ...entries] = args
  .filter(
    (arg) =>
      ![
        "--profile",
        "--fs-counts",
        "--tls",
        "--node-preconnect",
        "--inference",
        "--realistic",
      ].includes(arg),
  )
  .map((arg) => path.resolve(arg));
assert(output && entries.length, "Pass an output directory and built worker entrypoints");
await mkdir(output, { recursive: true });
// Tool constructors in the parent must use synthetic state too.
process.env.OPENCLAW_STATE_DIR = path.join(output, "harness-state");
process.env.OPENCLAW_CONFIG_PATH = path.join(output, "harness-config.json");
const github = githubCheckout
  ? {
      token: "synthetic-boot-github-token",
      login: "boot-fixture",
      branch: "openclaw/boot-session",
      remoteUrl: "https://github.com/fixture/boot.git",
      gitAuthor: { name: "Boot Fixture", email: "boot@example.invalid" },
    }
  : undefined;
const gitConfig = path.join(output, "synthetic.gitconfig");
if (github) {
  assert(!workspace, "GitHub fixtures create their own checkout; omit --workspace");
  workspace = path.join(output, "prepared-checkout");
  await mkdir(workspace);
  const origin = path.join(output, "origin.git");
  const git = (cwd: string, ...gitArgs: string[]) =>
    execFileSync("git", ["-C", cwd, ...gitArgs], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
      },
      stdio: "pipe",
    });
  git(output, "init", "--bare", origin);
  git(workspace, "init", `--initial-branch=${github.branch}`);
  git(
    workspace,
    "-c",
    "user.name=Boot Fixture",
    "-c",
    "user.email=boot@example.invalid",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-m",
    "Prepared workspace",
  );
  git(workspace, "remote", "add", "origin", origin);
  git(
    workspace,
    "push",
    "origin",
    `HEAD:refs/heads/${githubCheckout === "present" ? github.branch : "main"}`,
  );
  git(output, "config", "--file", gitConfig, `url.${origin}.insteadOf`, github.remoteUrl);
  if (githubFetchMs > 0) {
    const uploadPack = path.join(output, "delayed-upload-pack.cjs");
    await writeFile(
      uploadPack,
      `const { spawnSync } = require("node:child_process");
setTimeout(() => {
  const child = spawnSync("git", ["upload-pack", ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(child.status ?? 1);
}, ${githubFetchMs});
`,
    );
    git(
      workspace,
      "config",
      "remote.origin.uploadpack",
      `${quoteCliArg(process.execPath)} ${quoteCliArg(uploadPack)}`,
    );
  }
}
const tlsOptions = tls
  ? await (async () => {
      const keyPath = path.join(output, "tls-key.pem");
      const certPath = path.join(output, "tls-cert.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-subj",
          "/CN=localhost",
          "-days",
          "1",
        ],
        { stdio: "ignore" },
      );
      return { key: await readFile(keyPath), cert: await readFile(certPath) };
    })()
  : undefined;
// Materialize the bundled catalog, never operator-installed skills or credentials.
const skillResources = realistic
  ? await (async () => {
      const { readdir } = await import("node:fs/promises");
      const { prepareSkillBundle } = await import("../../src/skills/library/bundle.js");
      const { parseSkillFrontmatter } = await import("../../src/skills/loading/frontmatter.js");
      const root = fileURLToPath(new URL("../../skills/", import.meta.url));
      const skills = [];
      for (const skillEntry of (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .toSorted((a, b) => a.name.localeCompare(b.name))) {
        const name = skillEntry.name;
        const content = await readFile(path.join(root, name, "SKILL.md"), "utf8");
        const metadata = parseSkillFrontmatter(content);
        const files = [{ path: "SKILL.md", content }];
        skills.push({
          name,
          description: metadata.description ?? name,
          sourcePath: `/gateway/skills/${name}/SKILL.md`,
          revision: prepareSkillBundle(files).revision,
          files,
        });
      }
      assert.equal(skills.length, 52);
      return { version: 1 as const, skills };
    })()
  : undefined;
const rows: Record<string, number | string | boolean | number[]>[] = [];
let admissionBytes: string | undefined;
let helloBytes: string | undefined;
let toolSurfaceBytes: string | undefined;
let inferenceBytes: string | undefined;
const variants = entries.flatMap((entry) =>
  (nodePreconnect ? [false, true] : [false]).map((preconnect) => ({ entry, preconnect })),
);
for (let sample = -1; sample < (profile || countFs ? 1 : samples); sample++) {
  for (const variant of sample % 2 === 0 ? variants.toReversed() : variants) {
    const { entry, preconnect } = variant;
    const label = String(variants.indexOf(variant));
    const root = path.join(output, `${label}-${sample}`);
    const workspaceDir = workspace ?? root;
    await mkdir(root, { recursive: true });
    const httpsServer = tlsOptions ? https.createServer(tlsOptions) : undefined;
    const gateway = httpsServer
      ? new WebSocketServer({ server: httpsServer, perMessageDeflate: GATEWAY_PER_MESSAGE_DEFLATE })
      : new WebSocketServer({
          host: "127.0.0.1",
          port: 0,
          perMessageDeflate: GATEWAY_PER_MESSAGE_DEFLATE,
        });
    if (httpsServer) {
      httpsServer.listen(0, "127.0.0.1");
    }
    await once(httpsServer ?? gateway, "listening");
    const address = (httpsServer ?? gateway).address();
    assert(address && typeof address === "object");
    const peers = new Set<net.Socket>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const delay = (ms: number, action: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        action();
      }, ms);
      timers.add(timer);
    };
    const proxy = net.createServer((client) => {
      peers.add(client);
      // Model the remote TCP handshake as well as application/TLS flight latency.
      client.pause();
      delay(rttMs, () => {
        if (client.destroyed) {
          return;
        }
        const upstream = net.connect(address.port, "127.0.0.1");
        peers.add(upstream);
        for (const [from, to] of [
          [client, upstream],
          [upstream, client],
        ] as const) {
          from.on("data", (chunk: Buffer) =>
            delay(rttMs / 2, () => {
              if (!to.destroyed) {
                to.write(chunk);
              }
            }),
          );
          from.on("end", () => delay(rttMs / 2, () => to.end()));
          from.on("error", () => to.destroy());
          from.on("close", () => {
            peers.delete(from);
            to.destroy();
          });
        }
        upstream.once("connect", () => client.resume());
      });
    });
    if (rttMs > 0) {
      await once(proxy.listen(0, "127.0.0.1"), "listening");
    }
    const proxyAddress = proxy.address();
    const port =
      proxyAddress && typeof proxyAddress === "object" ? proxyAddress.port : address.port;
    const policy = {
      workspaceOnly: true,
      readOnly: false,
      applyPatchEnabled: true,
      applyPatchWorkspaceOnly: true,
      imageSanitization: {},
    };
    const execAuthority = { host: "gateway", security: "full", ask: "off" } as const;
    const tools: Array<{
      id: string;
      execution: "placement" | "gateway";
      definition: ReturnType<typeof projectAgentToolDefinition>;
    }> = createWorkerPlacementTools({
      policy,
      cwd: workspaceDir,
      containmentRoot: workspaceDir,
      execAuthority,
      agentId: "boot-agent",
      sessionKey: "boot-session",
      sessionId: "boot-session",
      runId: "boot-run",
    }).map((tool) => ({
      id: tool.name,
      execution: "placement",
      definition: projectAgentToolDefinition(tool),
    }));
    if (realistic) {
      const { createOpenClawToolsAsync } = await import("../../src/agents/openclaw-tools.js");
      const gatewayTools = await createOpenClawToolsAsync({
        config: { plugins: { enabled: false } },
        workspaceDir,
        agentDir: path.join(root, "agent"),
        authProfileStore: { version: 1, profiles: {} },
      });
      tools.push(
        ...gatewayTools
          .filter(
            (tool) =>
              !tools.some((existing) => existing.id === tool.name) &&
              !["browser", "computer"].includes(tool.name),
          )
          .map((tool) => ({
            id: tool.name,
            execution: "gateway" as const,
            definition: projectAgentToolDefinition(tool),
          })),
      );
    }
    const descriptor = {
      version: 4,
      connectionEndpoint: {
        kind: "websocket" as const,
        url: `${tls ? "wss" : "ws"}://127.0.0.1:${port}${WORKER_PUBLIC_INGRESS_PATH}`,
        ...(tlsOptions
          ? { tlsFingerprint: new X509Certificate(tlsOptions.cert).fingerprint256 }
          : {}),
      },
      admission: {
        environmentId: "boot-environment",
        credential: "synthetic-boot-credential",
        sessionId: "boot-session",
        ownerEpoch: 1,
        rpcSetVersion: WORKER_RPC_SET_VERSION,
        handshake: {
          bundleHash: "a".repeat(64),
          openclawVersion: "boot-bench",
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
        },
      },
      assignment: {
        agentId: "boot-agent",
        runId: "boot-run",
        turnId: "boot-turn",
        operationalRunInstance: { instanceId: "boot-instance", runId: "boot-run" },
        agentRuntimeIdentityToken: "synthetic-runtime-token",
        prompt:
          "Inspect src/worker/worker.runtime.ts and explain the first-turn startup path. Use read and exec as needed; do not edit files.",
        systemPrompt:
          "You are a coding assistant working in an OpenClaw repository. Inspect source before answering. Preserve unrelated work." +
          (skillResources
            ? "\n<available_skills>\n" +
              skillResources.skills
                .map(
                  (skill) =>
                    `  <skill>\n    <name>${skill.name}</name>\n    <description>${skill.description.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</description>\n    <location>${skill.sourcePath}</location>\n  </skill>`,
                )
                .join("\n") +
              "\n</available_skills>\n"
            : ""),
        workspaceDir,
        skillResources,
        ...(github ? { github } : {}),
        suppressPromptTranscript: false,
        initialMessages: [],
        modelRef: { provider: "fake", model: "boot-model" },
        inferenceOptions: {},
        transcript: { baseLeafId: null, nextSeq: 1 },
        liveEvents: { ackedSeq: 0, nextSeq: 1 },
        toolAuthority: {
          allowedToolNames: tools.map((tool) => tool.definition.name),
          exec: execAuthority,
        },
      },
    };
    const preAdmissionRequests: string[] = [];
    let helloAt = 0;
    let admitAt = 0;
    let inferenceAt = 0;
    let inputCommits = 0;
    const requests: string[] = [];
    let connections = 0;
    gateway.on("connection", (socket) => {
      connections++;
      assert(installGatewayDeflateCodec(socket), "Both paths must negotiate Gateway compression");
      socket.on("message", (data) => {
        const frame = JSON.parse(rawDataToString(data));
        requests.push(frame.method);
        if (!admitAt) {
          preAdmissionRequests.push(frame.method);
        }
        let payload;
        if (frame.method === "connect") {
          const normalized = JSON.stringify(frame.params);
          helloBytes ??= normalized;
          assert.equal(normalized, helloBytes, "Relay must preserve worker authentication bytes");
          helloAt = performance.timeOrigin + performance.now();
          payload = {
            type: "worker-hello-ok",
            ...descriptor.admission,
            credential: undefined,
            handshake: undefined,
            protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
            credentialExpiresAtMs: Date.now() + 60000,
            policy: { heartbeatIntervalMs: 60000, maxPayload: 25 * 1024 * 1024 },
            toolSurface: {
              generation: "boot-surface",
              tools,
              presentation: {
                codeMode: {
                  enabled: false,
                  executor: "node",
                  mode: "only",
                  timeoutMs: 10000,
                  memoryLimitBytes: 67108864,
                  maxOutputBytes: 65536,
                  maxSnapshotBytes: 10485760,
                  maxPendingToolCalls: 16,
                  snapshotTtlSeconds: 900,
                  searchDefaultLimit: 8,
                  maxSearchLimit: 50,
                },
                toolSearch: {
                  enabled: false,
                  mode: "tools",
                  searchDefaultLimit: 8,
                  maxSearchLimit: 50,
                },
                forceDirectMessageTool: false,
                ...(skillResources
                  ? {
                      skills: skillResources.skills.map((skill) => ({
                        name: skill.name,
                        description: skill.description,
                        location: skill.sourcePath,
                      })),
                    }
                  : {}),
              },
              policy,
            },
          };
          const normalizedSurface = JSON.stringify(payload.toolSurface).replaceAll(
            workspaceDir,
            "<workspace>",
          );
          toolSurfaceBytes ??= normalizedSurface;
          assert.equal(
            normalizedSurface,
            toolSurfaceBytes,
            "Startup must preserve the tool surface",
          );
        } else if (frame.method === "worker.turn.admit") {
          admitAt = performance.timeOrigin + performance.now();
          const normalized = JSON.stringify(frame.params).replaceAll(workspaceDir, "<workspace>");
          admissionBytes ??= normalized;
          assert.equal(
            normalized,
            admissionBytes,
            "Startup must preserve the prepared prompt and history",
          );
          payload = inference ? { outcome: "allow", baseLeafId: null } : { outcome: "block" };
        } else if (inference && frame.method === "worker.transcript.commit") {
          if (!inferenceAt) {
            inputCommits++;
          }
          payload = {
            entryIds: frame.params.messages.map(
              (_: unknown, index: number) => `entry-${frame.params.seq}-${index}`,
            ),
            newLeafId: `leaf-${frame.params.seq}`,
          };
        } else if (inference && frame.method === "worker.inference.start") {
          assert.equal(inferenceAt, 0, "Exactly one provider request per turn");
          assert(inputCommits > 0, "Input commit must precede inference on the socket");
          inferenceAt = performance.timeOrigin + performance.now();
          const normalized = JSON.stringify(frame.params.context, (key, value) =>
            key === "timestamp" ? 0 : value,
          ).replaceAll(workspaceDir, "<workspace>");
          inferenceBytes ??= normalized;
          assert.equal(normalized, inferenceBytes, "Inference must preserve the prepared input");
          socket.send(
            JSON.stringify({
              type: "res",
              id: frame.id,
              ok: true,
              payload: { status: "accepted" },
            }),
          );
          const { runEpoch, sessionId, runId, turnId } = frame.params;
          socket.send(
            JSON.stringify({
              type: "event",
              event: "worker.inference.terminal",
              payload: {
                runEpoch,
                sessionId,
                runId,
                turnId,
                seq: 1,
                outcome: {
                  type: "done",
                  message: {
                    role: "assistant",
                    api: "openai-responses",
                    ...descriptor.assignment.modelRef,
                    content: [{ type: "text", text: "Synthetic benchmark reply." }],
                    stopReason: "stop",
                    timestamp: 1,
                    usage: {
                      input: 1,
                      output: 1,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 2,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                  },
                },
              },
            }),
          );
          return;
        } else {
          assert.equal(frame.method, "worker.live-event");
          payload = { ackedSeq: frame.params.seq };
        }
        // Preserve real schema shapes; model the larger live plugin surface's wire size separately.
        if (realistic && frame.method === "connect") {
          const bytes = Buffer.byteLength(
            JSON.stringify({ type: "res", id: frame.id, ok: true, payload }),
          );
          let remaining = Math.max(0, 323000 - bytes);
          for (const tool of tools) {
            const count = Math.min(remaining, 60000 - tool.definition.description.length);
            tool.definition.description += " ".repeat(count);
            remaining -= count;
          }
          assert.equal(remaining, 0);
        }
        const response = JSON.stringify({ type: "res", id: frame.id, ok: true, payload });
        if (frame.method === "connect") {
          console.error(
            JSON.stringify({
              helloOkBytes: Buffer.byteLength(response),
              tools: tools.length,
              skills: skillResources?.skills.length ?? 0,
            }),
          );
        }
        socket.send(response);
      });
    });
    const metrics = path.join(root, "metrics.json");
    const probe = `import {writeFileSync} from 'node:fs';
const entry=performance.timeOrigin+performance.now();
${
  profile
    ? `const stderrWrite = process.stderr.write.bind(process.stderr);
function workerConnectProfileBoundary() {
  const until = performance.now() + 5;
  while (performance.now() < until) {}
}
process.stderr.write = (chunk, ...args) => {
  if (typeof chunk === 'string' && chunk.startsWith('{"level":"debug","type":"worker-startup"') && JSON.parse(chunk).phase === 'connect-start') {
    workerConnectProfileBoundary();
  }
  return stderrWrite(chunk, ...args);
};`
    : ""
}
process.once('exit',()=>writeFileSync(${JSON.stringify(metrics)},JSON.stringify({entry,epochMs:Date.now(),monotonicUs:Number(process.hrtime.bigint()/1000n),...process.resourceUsage()})));`;
    // Exclude collection of the harness's TypeScript/compiler imports from node relay work.
    if (nodePreconnect) {
      globalThis.gc?.();
    }
    const parentCpu = process.cpuUsage();
    const launchAt = performance.timeOrigin + performance.now();
    const relay = preconnect
      ? await openNodeWorkerGatewayProxy(descriptor.connectionEndpoint, {})
      : undefined;
    if (launchLeadMs > 0) {
      await delayLaunch(
        Math.max(0, launchLeadMs - (performance.timeOrigin + performance.now() - launchAt)),
      );
    }
    const spawnedAt = performance.timeOrigin + performance.now();
    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [
        ...(profile && sample >= 0
          ? ["--cpu-prof", `--cpu-prof-dir=${output}`, `--cpu-prof-name=${label}-turn.cpuprofile`]
          : []),
        "--import",
        `data:text/javascript,${encodeURIComponent(probe)}`,
        ...(countFs
          ? ["--import", fileURLToPath(new URL("./worker-boot-probe.mjs", import.meta.url))]
          : []),
        entry,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          OPENCLAW_STATE_DIR: path.join(root, "state"),
          OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
          OPENCLAW_BOOT_FS_COUNTS: countFs ? path.join(root, "fs-counts.json") : undefined,
          OPENCLAW_BOOT_WORKSPACE: workspaceDir,
          NODE_COMPILE_CACHE: path.join(output, "compile-cache"),
          ...(github
            ? { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0" }
            : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    try {
      child.stdin.end(
        JSON.stringify(relay ? { ...descriptor, connectionEndpoint: relay.endpoint } : descriptor),
      );
      const [code] = await once(child, "close");
      assert.equal(code, 0, stderr);
      assert.match(stdout, /"status":"completed"/);
      assert(admitAt > helloAt);
      assert.deepEqual(preAdmissionRequests, ["connect", "worker.turn.admit"]);
      assert.equal(connections, 1, "Preconnection must replace the worker's upstream dial");
      if (inference) {
        assert(inferenceAt > admitAt);
      }
      await writeFile(path.join(root, "stderr.log"), stderr);
      const usage = JSON.parse(await readFile(metrics, "utf8"));
      const parentUsage = process.cpuUsage(parentCpu);
      const parentCpuMs = (parentUsage.user + parentUsage.system) / 1000;
      const phases = new Map<string, number>(
        stderr.split("\n").flatMap((line) => {
          if (!line.startsWith('{"level":"debug","type":"worker-startup"')) {
            return [];
          }
          const event = JSON.parse(line);
          return [[event.phase, event.atMs] as const];
        }),
      );
      const row = {
        ...(githubCheckout ? { githubCheckout, githubFetchMs } : {}),
        ...Object.fromEntries(
          [...phases].map(([phase, at]) => [
            `phase:${phase}`,
            at - phases.get("hello-ok-received")!,
          ]),
        ),
        helloToToolsMs: phases.get("prompt-tools-ready")! - phases.get("hello-ok-received")!,
        runtimeToToolsMs: phases.get("prompt-tools-ready")! - phases.get("turn-runtime-imported")!,
        label,
        sample,
        rttMs,
        tls,
        preconnect,
        launchLeadMs,
        connections,
        preAdmissionRequests: preAdmissionRequests.length,
        load: loadavg(),
        spawnToConnectMs: phases.get("connect-start")! - spawnedAt,
        spawnToHelloHandledMs: phases.get("hello-ok-received")! - spawnedAt,
        entryToConnectMs: phases.get("connect-start")! - usage.entry,
        helloToAdmitSentMs: phases.get("turn-admit-sent")! - phases.get("hello-ok-received")!,
        entryToHelloMs: helloAt - usage.entry,
        helloToAdmitMs: admitAt - helloAt,
        entryToAdmitMs: admitAt - usage.entry,
        launchToAdmitMs: admitAt - launchAt,
        ...(inference
          ? {
              helloToInferenceMs: inferenceAt - phases.get("hello-ok-received")!,
              admitToInferenceMs: inferenceAt - admitAt,
              entryToInferenceMs: inferenceAt - usage.entry,
              inputCommits,
              requests: requests.length,
            }
          : {}),
        cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1000,
        parentCpuMs,
        totalCpuMs: parentCpuMs + (usage.userCPUTime + usage.systemCPUTime) / 1000,
        parentRssKiB: process.memoryUsage().rss / 1024,
        maxRssKiB: usage.maxRSS,
        ...(countFs
          ? { fsCounts: JSON.parse(await readFile(path.join(root, "fs-counts.json"), "utf8")) }
          : {}),
      };
      console.log(JSON.stringify(row));
      if (sample >= 0) {
        rows.push(row);
      }
    } finally {
      child.kill();
      relay?.close();
      for (const timer of timers) {
        clearTimeout(timer);
      }
      for (const peer of peers) {
        peer.destroy();
      }
      if (proxy.listening) {
        await new Promise<void>((resolve) => {
          proxy.close(() => resolve());
        });
      }
      for (const client of gateway.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        gateway.close(() => resolve());
      });
      if (httpsServer) {
        await new Promise<void>((resolve) => {
          httpsServer.close(() => resolve());
        });
      }
    }
  }
}
await writeFile(
  path.join(output, "results.json"),
  JSON.stringify({ entries, workspace, rttMs, tls, rows }, null, 2),
);

if (realistic) {
  const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
  await closeOpenClawStateDatabaseAsync();
}
