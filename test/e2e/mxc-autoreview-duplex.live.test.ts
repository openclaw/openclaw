import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { createTestOperatorAuthority } from "../../src/agents/admitted-run-context.test-support.js";
import { resolveSandboxSkillRuntimeInputs } from "../../src/agents/embedded-agent-runner/sandbox-skills.js";
import { resolveOpenClawPluginToolsForOptionsAsync } from "../../src/agents/openclaw-plugin-tools.js";
import { preparePluginToolExecutionCapabilities } from "../../src/agents/plugin-tool-execution.js";
import { createConfig } from "../../src/agents/sandbox/context-custody.test-support.js";
import { resolveSandboxContext } from "../../src/agents/sandbox/context.js";
import { useSandboxRegistryState } from "../../src/agents/sandbox/registry.test-support.js";
import { readConfigFileSnapshot } from "../../src/config/io.js";
import { isMissingPathError } from "../../src/infra/errno.js";
import { buildPluginCapabilitySummary } from "../../src/plugins/capability-summary.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../../src/plugins/installed-plugin-index-records.js";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import { ensurePluginRegistryLoaded } from "../../src/plugins/runtime/runtime-registry-loader.js";
import { buildSkillSnapshot } from "../../src/skills/loading/workspace-skill-prompt.js";
import {
  buildFakeProvider,
  readWireRequest,
  writeReply,
} from "../helpers/fake-model-transports.js";
import { closeHttpServer, listenLoopback } from "../helpers/gateway-integration-fixtures.js";
import {
  base,
  sandboxConfig,
  seedGitWorkspace,
  setupMxcWorkspace,
} from "./mxc-autoreview.test-support.js";

const state = useSandboxRegistryState("mxc-autoreview-duplex-");
const api = "openai-completions";
const externalSkill = process.env.OPENCLAW_E2E_AUTOREVIEW_SKILL;
const marker = "private workspace instructions must stay out of the reviewer";
it.runIf(parsePermissiveBooleanToken(process.env.OPENCLAW_E2E_MXC_AUTOREVIEW) === true)(
  "runs the installed Rust guest through Windows MXC with caller model and cancellation policy",
  async () => {
    expect(process.platform).toBe("win32");
    if (!externalSkill || !path.isAbsolute(externalSkill)) {
      throw new Error(
        "Set OPENCLAW_E2E_AUTOREVIEW_SKILL to the absolute exported Windows skill directory.",
      );
    }
    await using resources = new AsyncDisposableStack();
    const workspace = path.join(state.root, "agent");
    const external = await fs.realpath(externalSkill);
    const installed = path.join(state.root, "skills", "autoreview");
    await fs.mkdir(path.dirname(installed));
    await fs.cp(external, installed, { recursive: true, errorOnExist: true, force: false });

    let phase: "allowed" | "denied" | "revoked" | "interrupted" = "allowed";
    let abortOnRequest: (() => void) | undefined;
    let wireFailure: Error | undefined;
    let calls = 0;
    let delivered = 0;
    async function serveReview(req: IncomingMessage, res: ServerResponse) {
      try {
        expect(req.method).toBe("POST");
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 4_000_000) {
            throw new Error("Oversize reviewer request");
          }
          chunks.push(Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const wire = readWireRequest(api, body);
        calls++;
        expect(body.model).toBe(provider.config.models[0]!.id);
        expect(wire.tools).toBe("[]");
        expect(wire.text).not.toContain(marker);
        expect(wire.text).toContain("+  return total > 100;");
        expect(phase).not.toBe("denied");
        if (abortOnRequest) {
          abortOnRequest();
          return;
        }
        const finding = {
          title: "Restore the inclusive threshold",
          body: "An order of exactly 100 loses its discount.",
          priority: "P2",
          confidence: 1,
          category: "regression",
          code_location: { file_path: "discount.js", line: 3 },
          source_attribution: {
            record_id: /record_id=([a-f0-9]{64})/.exec(wire.text)?.[1],
            target: "index",
            source_id: /index source_id=([a-f0-9]{64})/.exec(wire.text)?.[1],
            side: "present",
            column: 3,
            excerpt: "return total > 100;",
          },
        };
        expect(finding.source_attribution.record_id).toBeTruthy();
        expect(finding.source_attribution.source_id).toBeTruthy();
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
        wireFailure =
          error instanceof Error ? error : new Error("Reviewer fixture failed", { cause: error });
        res.writeHead(400);
        res.end("Reviewer fixture rejected this request.");
      }
    }
    const server = createServer((req, res) => {
      void serveReview(req, res);
    });
    const origin = await listenLoopback(server);
    resources.defer(() => closeHttpServer(server));
    const provider = buildFakeProvider(api, origin);
    const model = provider.config.models[0]!.id;
    const initialConfig = createConfig(sandboxConfig(state.root), {
      agents: {
        defaults: {
          workspace,
          skipBootstrap: true,
          model: { primary: provider.modelRef },
          models: {
            [provider.modelRef]: { agentRuntime: { id: "openclaw" } },
            [provider.smallModelRef]: { agentRuntime: { id: "openclaw" } },
          },
        },
      },
      update: { checkOnStart: false },
      skills: { load: { watch: false } },
      models: { providers: { [provider.providerId]: provider.config } },
      plugins: {
        allow: ["autoreview", "mxc"],
        entries: {
          autoreview: { enabled: true },
          mxc: { enabled: true, config: { network: "none" } },
        },
      },
      tools: { allow: ["autoreview"], sandbox: { tools: { allow: ["autoreview"] } } },
    });
    const configFile = path.join(state.root, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configFile);
    await fs.writeFile(configFile, JSON.stringify(initialConfig));
    const cli = fileURLToPath(new URL("../../openclaw.mjs", import.meta.url));
    const plugin = await fs.realpath(
      fileURLToPath(new URL("../../dist/extensions/mxc", import.meta.url)),
    );
    const loaded = loadPluginManifest(plugin);
    if (!loaded.ok) {
      throw new Error(loaded.error);
    }
    expect(loaded.manifest.id).toBe("mxc");
    expect(loaded.manifest.configContracts?.dangerousFlags).toEqual([
      { path: "network", equals: "default" },
    ]);
    const { declared } = buildPluginCapabilitySummary({
      manifest: loaded.manifest,
      origin: "global",
    });
    expect(Object.entries(declared).filter(([, values]) => values.length)).toEqual([
      ["dangerousConfigFlags", ["network"]],
    ]);
    await promisify(execFile)(
      process.execPath,
      [cli, "plugins", "install", "--link", "--force", "--accept-capabilities", plugin],
      {
        timeout: 90_000,
        maxBuffer: 128_000,
      },
    );
    expect(
      (await readPersistedInstalledPluginIndexInstallRecordsAsync({ stateDir: state.root }))?.mxc,
    ).toMatchObject({
      source: "path",
      sourcePath: plugin,
      installPath: plugin,
      acceptedSurface: declared,
    });
    expect(await setupMxcWorkspace(resources, state.root)).toBe(workspace);
    const snapshotConfig = await readConfigFileSnapshot();
    expect(snapshotConfig.valid).toBe(true);
    const config = snapshotConfig.runtimeConfig;
    expect(config.plugins?.load?.paths).toContain(plugin);
    resources.defer(
      await ensurePluginRegistryLoaded({ scope: "local-agent", config, workspaceDir: workspace }),
    );
    await fs.writeFile(path.join(workspace, "AGENTS.md"), marker);
    const sessionKey = "agent:main:mxc-autoreview";
    const snapshot = await buildSkillSnapshot(workspace, { config, skillFilter: ["autoreview"] });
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
    resources.defer(() => sandbox[Symbol.dispose]?.());
    const selected = resolveSandboxSkillRuntimeInputs({
      sandbox,
      skillsAnchorWorkspace: workspace,
      skillsSnapshot: snapshot,
    });
    const specs = vi.spyOn(sandbox.backend, "buildExecSpec");
    const { git, source } = await seedGitWorkspace(sandbox.workspaceDir, state.root);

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
    expect(await resolve(new AbortController(), new AbortController(), true)).toBeUndefined();
    expect(specs).not.toHaveBeenCalled();
    vi.stubEnv("VITEST", undefined);
    for (const next of ["allowed", "denied", "revoked", "interrupted"] as const) {
      phase = next;
      const caller = new AbortController();
      const authority = new AbortController();
      const before = calls;
      const tool = await resolve(caller, authority);
      if (!tool) {
        throw new Error("The registered Auto Review tool was unavailable in the MXC sandbox.");
      }
      abortOnRequest =
        phase === "revoked"
          ? () => authority.abort(new Error("Model authority revoked"))
          : phase === "interrupted"
            ? () => caller.abort(new Error("Tool invocation interrupted"))
            : undefined;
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
      expect(delivered).toBe(1);
      expect(await fs.readFile(source, "utf8")).toBe(base);
      await assertNoPublishedFiles();
    }
    const helpers = specs.mock.calls.map(([spec]) => spec.argv?.slice(1, 3));
    expect(helpers.filter((args) => args?.join(" ") === "guest stream-v1")).toHaveLength(4);
    expect(helpers.filter((args) => args?.join(" ") === "guest verify-stream-v1")).toHaveLength(4);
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
      }
    }
  },
  420_000,
);
