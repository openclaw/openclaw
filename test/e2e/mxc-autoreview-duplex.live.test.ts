import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { createTestOperatorAuthority } from "../../src/agents/admitted-run-context.test-support.js";
import { resolveSandboxSkillRuntimeInputs } from "../../src/agents/embedded-agent-runner/sandbox-skills.js";
import { resolveOpenClawPluginToolsForOptionsAsync } from "../../src/agents/openclaw-plugin-tools.js";
import { preparePluginToolExecutionCapabilities } from "../../src/agents/plugin-tool-execution.js";
import { resolveSandboxContext } from "../../src/agents/sandbox/context.js";
import { useSandboxRegistryState } from "../../src/agents/sandbox/registry.test-support.js";
import { readConfigFileSnapshot } from "../../src/config/io.js";
import { hasErrnoCode, isMissingPathError } from "../../src/infra/errno.js";
import { isPathInside } from "../../src/infra/path-guards.js";
import { createPluginCache } from "../../src/plugins/plugin-cache.js";
import { ensurePluginRegistryLoaded } from "../../src/plugins/runtime/runtime-registry-loader.js";
import * as brokerHost from "../../src/process/spawn-broker/host.js";
import { buildSkillSnapshot } from "../../src/skills/loading/workspace-skill-prompt.js";
import {
  buildFakeProvider,
  readWireRequest,
  writeReply,
} from "../helpers/fake-model-transports.js";
import { closeHttpServer, listenLoopback } from "../helpers/gateway-integration-fixtures.js";
import {
  withMxcFixtureGateway,
  writeMxcFixtureConfig,
} from "./mxc-autoreview-gateway.test-support.js";
import { installMxcCandidate } from "./mxc-autoreview-install.test-support.js";
import {
  requireReviewerCheck,
  ReviewerFixtureError,
  stagedFixtureFinding,
} from "./mxc-autoreview-reviewer.test-support.js";
import { base, seedGitWorkspace } from "./mxc-autoreview.test-support.js";
import {
  describeFixtureClaimHistory,
  identifyFixtureOwners,
  inspectFixtureCaptureRoots,
  inspectWindowsCaptureHolder,
  matchesFixtureRemovalFailure,
  observeFixtureClaimOwnership,
} from "./mxc-capture-owner.test-support.js";

let stateRemovalRefused = false;
let claimPhase = "managed install";
let claimObserver: ReturnType<typeof observeFixtureClaimOwnership>;
let caseCache: ReturnType<typeof createPluginCache> | undefined;
const witnessedJournals = new Set<string>();
const state = useSandboxRegistryState("mxc-autoreview-duplex-", undefined, {
  observeError(error) {
    stateRemovalRefused = matchesFixtureRemovalFailure(error, state.root);
  },
  async afterRuntimeTeardown() {
    // The runtime's outer afterEach closes prepared model snapshots and waits for
    // plugin cache retirement. Verify the witnessed journals before removing state.
    const states = await Promise.all(
      [...witnessedJournals].map((journal) =>
        fs.lstat(journal).then(
          () => "present",
          (error: unknown) => (hasErrnoCode(error, "ENOENT") ? "absent" : "unreadable"),
        ),
      ),
    );
    const { counts, pairs } = await inspectFixtureCaptureRoots(state.root);
    const claims = describeFixtureClaimHistory(pairs, witnessedJournals, claimObserver, caseCache);
    console.info(
      "[mxc-autoreview] capture ownership after runtime teardown",
      JSON.stringify({
        witnessedJournals: states.length,
        absentJournals: states.filter((status) => status === "absent").length,
        unreadableJournals: states.filter((status) => status === "unreadable").length,
        claims,
        ...counts,
      }),
    );
    expect(counts.capped).toBe(false);
    expect(counts.ordinary.journals + counts.compact.journals).toBe(0);
    expect(states.every((status) => status === "absent")).toBe(true);
    for (const { ownership } of claims) {
      expect(ownership.releasedRoots).toBe(ownership.allocatedRoots);
      expect(ownership.boundPins).toBe(0);
      expect(ownership.boundRoots).toBe(0);
      expect(ownership.pinnedReferences).toBe(0);
    }
  },
});
const api = "openai-completions";
const externalSkill = process.env.OPENCLAW_E2E_AUTOREVIEW_SKILL;
const marker = "private workspace instructions must stay out of the reviewer";
const enabled = parsePermissiveBooleanToken(process.env.OPENCLAW_E2E_MXC_AUTOREVIEW) === true;
const installBudgetMs = 420_000;
let identities: Awaited<ReturnType<typeof identifyFixtureOwners>> = [];
let observedBrokers: () => ReturnType<typeof brokerHost.createAttachmentBrokerHost>[] = () => [];

// The registry fixture owns removal after the runtime retires. A Windows recursive rm error reports
// only its top directory, so classify survivors after that failure and keep the original error.
afterAll(async () => {
  claimObserver?.[Symbol.dispose]();
  if (!enabled || !state.root) {
    return;
  }
  const stats = await fs.lstat(state.root).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      console.error("[mxc-autoreview] fixture cleanup residual root unreadable");
    }
  });
  if (!stats) {
    return;
  }
  const counts = {
    directories: 0,
    files: 0,
    links: 0,
    nativeImages: 0,
    sqlite: 0,
    sqliteLayout: { sharedState: 0, agentState: 0, captureOwner: 0, other: 0 },
    sqliteRole: { database: 0, journal: 0, wal: 0, shm: 0 },
    cachedNativeModules: 0,
    unreadable: 0,
    capped: false,
  };
  const loaded = createRequire(import.meta.url).cache;
  const queue = [state.root];
  let inspected = 0;
  for (const dir of queue) {
    if (inspected >= 256) {
      break;
    }
    try {
      if (
        (await fs.lstat(dir)).isSymbolicLink() ||
        path.relative(dir, await fs.realpath(dir)) !== ""
      ) {
        counts.links++;
        continue;
      }
      const handle = await fs.opendir(dir);
      for await (const entry of handle) {
        if (++inspected >= 256) {
          counts.capped = true;
          break;
        }
        const filename = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          counts.links++;
        } else if (entry.isDirectory()) {
          counts.directories++;
          queue.push(filename);
        } else if (entry.isFile()) {
          counts.files++;
          if (/\.(?:node|dll|exe)$/iu.test(entry.name)) {
            counts.nativeImages++;
            if (Object.hasOwn(loaded, filename)) {
              counts.cachedNativeModules++;
            }
          } else if (/\.sqlite(?:-shm|-wal|-journal)?$/iu.test(entry.name)) {
            counts.sqlite++;
            const relative = path.relative(state.root, filename).replaceAll("\\", "/");
            const role = /\.sqlite-(journal|wal|shm)$/iu.exec(relative)?.[1]?.toLowerCase();
            counts.sqliteRole[
              role === "journal" || role === "wal" || role === "shm" ? role : "database"
            ]++;
            const database = relative.replace(/-(?:journal|wal|shm)$/iu, "");
            if (/^state\/openclaw\.sqlite$/iu.test(database)) {
              counts.sqliteLayout.sharedState++;
            } else if (/^agents\/[^/]+\/agent\/openclaw-agent\.sqlite$/iu.test(database)) {
              counts.sqliteLayout.agentState++;
            } else if (/^tmp\/plugin-captures\/[^/]+\/owner\.sqlite$/iu.test(database)) {
              counts.sqliteLayout.captureOwner++;
            } else {
              counts.sqliteLayout.other++;
            }
          }
        }
      }
    } catch {
      counts.unreadable++;
    }
  }
  console.error("[mxc-autoreview] fixture cleanup residuals", JSON.stringify(counts));
  if (
    stateRemovalRefused &&
    !counts.capped &&
    !counts.unreadable &&
    !counts.links &&
    counts.files === 2 &&
    counts.sqliteLayout.captureOwner === 2 &&
    counts.sqliteRole.database === 1 &&
    counts.sqliteRole.journal === 1
  ) {
    const roles = await inspectWindowsCaptureHolder(state.root, identities).catch(() => ({
      status: "unavailable",
    }));
    console.error("[mxc-autoreview] capture holder observation", JSON.stringify(roles));
  }
});
let prepared: {
  external: string;
  sdkRoot: string;
  workspace: string;
  provider: ReturnType<typeof buildFakeProvider>;
  server: ReturnType<typeof createServer>;
};

beforeEach(async () => {
  if (!enabled) {
    return undefined;
  }
  expect(process.platform).toBe("win32");
  claimObserver = observeFixtureClaimOwnership(state.root, () => claimPhase);
  const brokers = vi.spyOn(brokerHost, "createAttachmentBrokerHost");
  observedBrokers = () =>
    brokers.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : []));
  if (!externalSkill || !path.isAbsolute(externalSkill)) {
    throw new Error(
      "Set OPENCLAW_E2E_AUTOREVIEW_SKILL to the absolute exported Windows skill directory.",
    );
  }
  const signal = AbortSignal.timeout(installBudgetMs);
  const external = await fs.realpath(externalSkill);
  const workspace = path.join(state.root, "agent");
  const unexpectedRequest = vi.fn((_request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(503).end("Reviewer is not admitted during installation.");
  });
  const server = createServer(unexpectedRequest);
  const origin = await listenLoopback(server);
  try {
    const provider = buildFakeProvider(api, origin);
    await writeMxcFixtureConfig(state.root, workspace, provider);
    const sdkRoot = await installMxcCandidate(
      state.root,
      state.make("mxc-release-archive-"),
      signal,
    );
    await logCaptureRoots("after installer readback");
    expect(unexpectedRequest).not.toHaveBeenCalled();
    server.off("request", unexpectedRequest);
    prepared = { external, sdkRoot, workspace, server, provider };
  } catch (error) {
    await closeHttpServer(server);
    throw error;
  }
  return () => closeHttpServer(server);
}, installBudgetMs + 10_000);

async function logCaptureRoots(stage: string) {
  const { counts, pairs } = await inspectFixtureCaptureRoots(state.root);
  expect(counts.capped).toBe(false);
  const claims = describeFixtureClaimHistory(pairs, witnessedJournals, claimObserver, caseCache);
  console.info(
    "[mxc-autoreview] capture generations",
    JSON.stringify({ stage, ...counts, claims }),
  );
  return claims;
}

function withFixtureGateway(run: (resources: AsyncDisposableStack) => Promise<void>) {
  return async () => {
    const cache = createPluginCache();
    caseCache = cache;
    claimPhase = "gateway setup";
    await withMxcFixtureGateway(
      state.root,
      prepared.workspace,
      cache,
      {
        async beforeRetirement() {
          await logCaptureRoots("after registry release");
          claimPhase = "case cache retirement";
        },
        async afterRetirement(summary) {
          const brokers = observedBrokers();
          identities = await identifyFixtureOwners(brokers).catch(() => []);
          await logCaptureRoots("after case cache retirement");
          claimPhase = "runtime teardown";
          console.info(
            "[mxc-autoreview] fixture cache retirement",
            JSON.stringify({
              ...summary,
              observedBrokers: brokers.length,
              brokersWithClaims: brokers.filter((broker) => broker.hasOpenNativeResourceClaims)
                .length,
              identifiedBrokers: identities.filter((owner) => owner.role === "broker").length,
              identifiedFixture: identities.some((owner) => owner.role === "fixture"),
            }),
          );
        },
      },
      run,
    );
  };
}

it.runIf(enabled)(
  "runs the installed Rust guest through Windows MXC with caller model and cancellation policy",
  withFixtureGateway(async (resources) => {
    const { external, workspace, server, provider } = prepared;
    const model = provider.config.models[0]!.id;
    const installed = path.join(state.root, "skills", "autoreview");
    await fs.mkdir(path.dirname(installed));
    await fs.cp(external, installed, { recursive: true, errorOnExist: true, force: false });

    let phase: "allowed" | "denied" | "revoked" | "interrupted" = "allowed";
    let abortOnRequest: (() => void) | undefined;
    let wireFailure: Error | undefined;
    let calls = 0;
    let delivered = 0;
    const requests = { allowed: 0, denied: 0, revoked: 0, interrupted: 0 };
    async function serveReview(req: IncomingMessage, res: ServerResponse) {
      try {
        requireReviewerCheck(req.method === "POST", "HTTP method");
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 4_000_000) {
            throw new ReviewerFixtureError("request size");
          }
          chunks.push(Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const wire = readWireRequest(api, body);
        calls++;
        requireReviewerCheck(body.model === provider.config.models[0]!.id, "admitted model");
        requireReviewerCheck(phase !== "denied", "caller model policy");
        const finding = stagedFixtureFinding(wire, sources, marker);
        if (abortOnRequest) {
          abortOnRequest();
          return;
        }
        const report = {
          review_completion: "complete",
          findings: [finding],
          overall_correctness: "patch is incorrect",
          overall_explanation: "The staged threshold excludes an eligible order.",
          overall_confidence: 1,
        };
        const content = JSON.stringify(report);
        if (body.stream) {
          writeReply(api, res, { text: content }, calls, { model: String(body.model) });
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-review",
              object: "chat.completion",
              created: 1,
              model: body.model,
              choices: [
                { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
              ],
            }),
          );
        }
        delivered++;
      } catch (error) {
        wireFailure ??=
          error instanceof ReviewerFixtureError
            ? error
            : new ReviewerFixtureError("request decoding or reply transport");
        res.writeHead(400);
        res.end(wireFailure.message);
      }
    }
    server.on("request", (req, res) => {
      void serveReview(req, res);
    });
    const snapshotConfig = await readConfigFileSnapshot();
    expect(snapshotConfig.valid).toBe(true);
    const config = snapshotConfig.runtimeConfig;
    claimPhase = "registry activation";
    resources.defer(
      await ensurePluginRegistryLoaded({ scope: "local-agent", config, workspaceDir: workspace }),
    );
    const activation = await logCaptureRoots("after plugin activation");
    expect(
      activation.some(
        ({ paired, layout, ownership }) =>
          paired && layout === "ordinary" && ownership.allocatedRoots > 0,
      ),
      "Plugin activation must allocate a witnessed ordinary capture",
    ).toBe(true);
    await fs.writeFile(path.join(workspace, "AGENTS.md"), marker);
    const sessionKey = "agent:main:mxc-autoreview";
    claimPhase = "skill snapshot";
    const snapshot = await buildSkillSnapshot(workspace, { config, skillFilter: ["autoreview"] });
    await logCaptureRoots("after skill snapshot");
    claimPhase = "sandbox preparation";
    const sandbox = await resolveSandboxContext({
      config,
      workspaceDir: workspace,
      sessionKey,
      skillsSnapshot: snapshot,
    });
    expect(sandbox?.attestedSkills?.map((skill) => skill.name)).toContain("autoreview");
    if (!sandbox?.backend) {
      throw new Error("Expected the live MXC sandbox");
    }
    resources.defer(async () => {
      claimPhase = "sandbox release";
      sandbox[Symbol.dispose]?.();
      await logCaptureRoots("after sandbox release");
      claimPhase = "registry release";
    });
    await logCaptureRoots("after sandbox preparation");
    const selected = resolveSandboxSkillRuntimeInputs({
      sandbox,
      skillsAnchorWorkspace: workspace,
      skillsSnapshot: snapshot,
    });
    const build = sandbox.backend.buildExecSpec.bind(sandbox.backend);
    let launchedExecutor: string | undefined;
    let observationFailed = false;
    const specs = vi.spyOn(sandbox.backend, "buildExecSpec").mockImplementation(async (command) => {
      const spec = await build(command);
      if (!launchedExecutor && !observationFailed) {
        // The native launcher consumes its payload immediately. Observe the real
        // producer before handing it off, preserving the backend's finalizer.
        try {
          const token = spec.finalizeToken as { payloadDir: string; payloadFile: string };
          const expected = path.join(token.payloadDir, "payload.json");
          const flag = spec.argv.indexOf("--payload-file");
          if (
            flag < 0 ||
            spec.argv[flag + 1] !== token.payloadFile ||
            token.payloadFile !== expected
          ) {
            throw new Error("Unexpected MXC launch payload argument.");
          }
          const descriptor = await fs.lstat(expected);
          if (!descriptor.isFile() || descriptor.nlink !== 1 || descriptor.size > 2_000_000) {
            throw new Error("Unexpected MXC launch payload.");
          }
          const payload = JSON.parse(await fs.readFile(expected, "utf8")) as {
            options?: { executablePath?: unknown };
          };
          if (typeof payload.options?.executablePath !== "string") {
            throw new Error("Missing MXC executor.");
          }
          launchedExecutor = payload.options.executablePath;
        } catch {
          observationFailed = true;
        }
      }
      return spec;
    });
    const { git, source, sources } = await seedGitWorkspace(sandbox.workspaceDir, state.root);

    const assertNoPublishedFiles = async () => {
      for (const name of ["report.json", "status.json"]) {
        await expect(fs.stat(path.join(sandbox.workspaceDir, name))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    };

    async function diagnoseGitStartup() {
      const commands = preparePluginToolExecutionCapabilities({ sandbox })(() => {}).sandbox!;
      const summary: string[] = [];
      async function probe(label: string, argv: string[], expected: RegExp | string) {
        let outcome: string;
        let diagnostic: string;
        try {
          const result = await commands.run({
            argv,
            signal: AbortSignal.timeout(15_000),
            maxOutputBytes: 8_192,
          });
          const matches =
            typeof expected === "string"
              ? result.stdout.trim() === expected
              : expected.test(result.stdout);
          outcome = matches ? "ok" : "unexpected output";
          if (result.code !== 0) {
            outcome = `exit ${result.code}`;
          }
          diagnostic = result.stderr;
        } catch (error) {
          outcome = "launcher error";
          diagnostic = error instanceof Error ? error.message : "";
        }
        const status = /0xc[0-9a-f]{7}/iu.exec(diagnostic)?.[0];
        summary.push(`${label}=${outcome}${status ? " " + status : ""}`);
      }
      await probe("system console", ["cmd.exe", "/d", "/c", "ver"], /Windows/i);
      const headRef = (await git("symbolic-ref", "-q", "HEAD")).stdout.trim();
      const prefix = path.resolve((await git("--exec-path")).stdout.trim(), "..", "..");
      const install = path.dirname(prefix);
      for (const [label, executable] of [
        ["bin", path.join(install, "bin", "git.exe")],
        ["cmd", path.join(install, "cmd", "git.exe")],
        ["native", path.join(prefix, "bin", "git.exe")],
      ] as const) {
        const entry = await fs.stat(executable).then(
          (stat) => (stat.isFile() ? "file" : "not a file"),
          (error: unknown) => (isMissingPathError(error) ? "absent" : "inspection error"),
        );
        if (entry !== "file") {
          summary.push(`${label}=${entry}`);
          continue;
        }
        await probe(`${label} version`, [executable, "--version"], /^git version /u);
        await probe(`${label} HEAD`, [executable, "symbolic-ref", "-q", "HEAD"], headRef);
      }
      return summary.join(", ");
    }

    async function resolve(caller: AbortController, authority: AbortController, denied = false) {
      const tools = await resolveOpenClawPluginToolsForOptionsAsync({
        options: {
          config,
          workspaceDir: workspace,
          agentSessionKey: sessionKey,
          sessionId: sessionKey,
          runId: "mxc-review",
          modelContextWindowTokens: provider.config.models[0]!.contextWindow,
          sandbox,
          sandboxed: true,
          pluginToolAllowlist: ["autoreview"],
          pluginToolDenylist: denied ? ["autoreview"] : [],
          abortSignal: caller.signal,
          assertInvocationCurrent: () => caller.signal.throwIfAborted(),
          pluginExecutionSkillsSnapshot: selected.skillsSnapshot,
          pluginExecutionAuthority: createTestOperatorAuthority({
            profileId: "reviewer",
            scopes: [],
            signal: authority.signal,
            modelPolicy: {
              models: [{ provider: provider.providerId, model }],
              allows: (ref) => ref.provider === provider.providerId && ref.model === model,
            },
          }),
        },
      });
      return tools.find((tool) => tool.name === "autoreview");
    }
    claimPhase = "denied tool discovery";
    expect(await resolve(new AbortController(), new AbortController(), true)).toBeUndefined();
    expect(specs).not.toHaveBeenCalled();
    await logCaptureRoots("after denied tool discovery");
    vi.stubEnv("VITEST", undefined);
    for (const next of ["allowed", "denied", "revoked", "interrupted"] as const) {
      phase = next;
      const caller = new AbortController();
      const authority = new AbortController();
      const before = calls;
      claimPhase = `${phase} tool resolution`;
      const tool = await resolve(caller, authority);
      if (!tool) {
        throw new Error("The registered Auto Review tool was unavailable in the MXC sandbox.");
      }
      await logCaptureRoots(`after ${claimPhase}`);
      abortOnRequest =
        phase === "revoked"
          ? () => authority.abort(new Error("Model authority revoked"))
          : phase === "interrupted"
            ? () => caller.abort(new Error("Tool invocation interrupted"))
            : undefined;
      claimPhase = `${phase} tool execution`;
      const run = tool.execute(
        phase,
        {
          mode: "local",
          passes: 1,
          timeoutSeconds: 90,
          maxPriority: "P3",
          model: phase === "denied" ? provider.smallModelRef : provider.modelRef,
        },
        caller.signal,
      );
      if (phase === "allowed") {
        const result = await run.catch(async (error: unknown) => {
          if (wireFailure) {
            throw wireFailure;
          }
          if (
            error instanceof Error &&
            error.message.includes(
              "Git refused repository ownership. Run Auto Review as the checkout owner or provide a checkout owned by the Windows guest.",
            )
          ) {
            expect(calls).toBe(0);
            expect(delivered).toBe(0);
            await assertNoPublishedFiles();
            console.info(
              "Git ownership refusal preceded model admission and produced no report or status.",
            );
            throw error;
          }
          if (error instanceof Error && error.message.includes("git symbolic-ref failed")) {
            const checks = await diagnoseGitStartup().catch(() => "diagnostics unavailable");
            throw new Error(`${error.message}. MXC startup checks: ${checks}`, { cause: error });
          }
          throw error;
        });
        expect(result.details).toMatchObject({
          report: { findings: [{ code_location: { file_path: "discount.js", line: 3 } }] },
          status: {
            status: "findings",
            report_produced: true,
            effective_models: [provider.modelRef],
          },
        });
      } else {
        await expect(run).rejects.toThrow(
          phase === "denied"
            ? /permitted|denied|allowed/i
            : /aborted|revoked|interrupted|cancelled/i,
        );
      }
      if (wireFailure) {
        throw wireFailure;
      }
      expect(calls - before).toBe(phase === "denied" ? 0 : 1);
      requests[phase] = calls - before;
      expect(delivered).toBe(1);
      expect(await fs.readFile(source, "utf8")).toBe(base);
      await assertNoPublishedFiles();
      await logCaptureRoots(`after ${claimPhase}`);
    }
    const helpers = specs.mock.calls.map(([spec]) => spec.argv?.slice(1, 3));
    expect(helpers.filter((args) => args?.join(" ") === "guest stream-v1")).toHaveLength(4);
    expect(helpers.filter((args) => args?.join(" ") === "guest verify-stream-v1")).toHaveLength(4);
    let removedDirectories = 0;
    for (const value of specs.mock.results) {
      if (value.type !== "return") {
        continue;
      }
      const token = (await value.value).finalizeToken as {
        payloadDir: string;
        sandboxTempDir: string;
      };
      for (const directory of [token.payloadDir, token.sandboxTempDir]) {
        await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
        removedDirectories++;
      }
    }
    console.info(
      "[mxc-autoreview] caller qualification",
      JSON.stringify({
        stagedFinding: "discount.js:3",
        requests,
        delivered,
        removedDirectories,
      }),
    );
    expect(observationFailed).toBe(false);
    expect(launchedExecutor).toBeDefined();
    const executor = launchedExecutor!;
    const generation = [...witnessedJournals]
      .map((journal) => path.dirname(journal))
      .find((root) => isPathInside(root, executor));
    expect(generation, "Launched SDK must reside in a witnessed capture generation").toBeDefined();
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    expect(path.basename(generation!)).toMatch(/^[a-z0-9]{25}$/u);
    const components = path.relative(generation!, executor).split(path.sep);
    expect(components[0]).toBe("c");
    expect(components[1]).toMatch(/^p[a-zA-Z0-9]{6}$/u);
    expect(components[2]).toMatch(/^b[a-zA-Z0-9]{6}$/u);
    expect(components.slice(3)).toEqual([
      "0",
      "node_modules",
      "@openclaw",
      "mxc-sandbox",
      "node_modules",
      "@microsoft",
      "mxc-sdk",
      "bin",
      arch,
      "wxc-exec.exe",
    ]);
    const artifactDigest = async (file: string) =>
      createHash("sha256")
        .update(await fs.readFile(file))
        .digest("hex");
    const installedExecutor = path.join(prepared.sdkRoot, "bin", arch, "wxc-exec.exe");
    expect((await fs.lstat(installedExecutor)).isFile()).toBe(true);
    expect(path.relative(installedExecutor, await fs.realpath(installedExecutor))).toBe("");
    const physical = await fs.realpath(executor);
    const admittedPhysical =
      path.relative(installedExecutor, physical) === "" ||
      [...witnessedJournals].some((journal) => isPathInside(path.dirname(journal), physical));
    expect(
      admittedPhysical,
      "Resolved executor must belong to the installed SDK or a witnessed native generation",
    ).toBe(true);
    expect(await artifactDigest(physical)).toBe(await artifactDigest(installedExecutor));
    expect(executor.length).toBeLessThan(260);
    console.info(
      "[mxc-autoreview] launched managed SDK",
      JSON.stringify({
        stateLength: state.root.length,
        executorLength: executor.length,
        matchesInstalledBytes: true,
      }),
    );
  }),
  420_000,
);
