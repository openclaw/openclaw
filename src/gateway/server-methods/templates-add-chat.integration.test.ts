import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelChoice } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import { resolveEffectiveToolPolicy } from "../../agents/agent-tools.policy.js";
import { isToolAllowedByPolicies } from "../../agents/tool-policy-match.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../../agents/tool-policy.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import { listConfiguredMcpServers } from "../../config/mcp-config.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import { resetSessionEntryLifecycle } from "../../config/sessions/session-accessor.js";
import {
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronJobCreate } from "../../cron/types.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../../plugins/installed-plugin-index-records.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { ClawHubSourceError } from "../../templates/clawhub-source-artifact.js";
import type { withResolvedClawHubSource } from "../../templates/clawhub-source.js";
import { digestTemplateBytes } from "../../templates/digest.js";
import { planTemplateAddForGateway } from "../../templates/gateway-add-plan.js";
import { templateSourceDirectory } from "../../templates/manifest-contract.js";
import { separatePublicTemplateScripts } from "../../templates/public-scripts.js";
import { readTemplateScripts, reviewTemplateScript } from "../../templates/script-review.js";
import { cronAddHandler } from "./cron-add.js";
import { createCronCallerClient } from "./cron.validation.test-support.js";
import { withGateway } from "./templates-add-chat.gateway.test-support.js";
import {
  coordinate,
  trust,
  skillIntegrity,
  expedia,
  travelCopilot,
  writeTemplate,
  exists,
} from "./templates-add-chat.package.test-support.js";
import { templatesHandlers } from "./templates.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

const { resolveSource, greeting, dependencyReport, skills, registry, probe, workspaceWrite } =
  vi.hoisted(() => ({
    resolveSource: vi.fn(),
    greeting: vi.fn(),
    dependencyReport: vi.fn(),
    skills: { preflight: vi.fn(), install: vi.fn() },
    registry: { detail: vi.fn(), artifact: vi.fn(), security: vi.fn(), download: vi.fn() },
    probe: { preflight: vi.fn(), artifact: vi.fn() },
    workspaceWrite: { fail: undefined as string | undefined, attempt: vi.fn() },
  }));
// mock-isolation: Registry delivery of the Template is external I/O. Admission, the

vi.mock("../../templates/clawhub-source.js", async (original) => ({
  ...(await original<typeof import("../../templates/clawhub-source.js")>()),
  prefetchClawHubSource: () => ({
    claim: async () => {
      throw new Error("The delivery fake resolves the Template source");
    },
    discard: async () => {},
  }),
  withResolvedClawHubSource: resolveSource,
}));
// mock-isolation: The registry's skill endpoints are external I/O; the fake writes the

vi.mock("../../skills/lifecycle/clawhub.js", async (original) => ({
  ...(await original<typeof import("../../skills/lifecycle/clawhub.js")>()),
  preflightSkillFromClawHub: skills.preflight,
  installSkillFromClawHub: skills.install,
}));
// mock-isolation: Sentinels. Chat-based Add must never reach the plugin registry or

vi.mock("../../infra/clawhub-packages.js", async (original) => ({
  ...(await original<typeof import("../../infra/clawhub-packages.js")>()),
  fetchClawHubPackageDetail: registry.detail,
  fetchClawHubPackageArtifact: registry.artifact,
  fetchClawHubPackageSecurity: registry.security,
}));
vi.mock("../../infra/clawhub-artifacts.js", async (original) => ({
  ...(await original<typeof import("../../infra/clawhub-artifacts.js")>()),
  downloadClawHubPackageArchive: registry.download,
}));
vi.mock("../../templates/plugin-capability-probe.js", async (original) => {
  const owner = await original<typeof import("../../templates/plugin-capability-probe.js")>();
  return {
    ...owner,
    preflightTemplatePluginPackage: (
      ...args: Parameters<typeof owner.preflightTemplatePluginPackage>
    ) => {
      probe.preflight(...args);
      return owner.preflightTemplatePluginPackage(...args);
    },
    probeTemplatePluginArtifact: (
      ...args: Parameters<typeof owner.probeTemplatePluginArtifact>
    ) => {
      probe.artifact(...args);
      return owner.probeTemplatePluginArtifact(...args);
    },
  };
});
// mock-isolation: Inject one workspace write failure; ownership and rollback stay real.
vi.mock("../../infra/fs-safe.js", async (original) => {
  const filesystem = await original<typeof import("../../infra/fs-safe.js")>();
  return {
    ...filesystem,
    root: async (...args: Parameters<typeof filesystem.root>) => {
      const root = await filesystem.root(...args);
      return new Proxy(root, {
        get(target, key, receiver) {
          if (key !== "write") {
            return Reflect.get(target, key, receiver);
          }
          return async (...write: Parameters<typeof root.write>) => {
            workspaceWrite.attempt(args[0], write[0]);
            if (write[0] === workspaceWrite.fail) {
              throw new Error("Fixture workspace disk write failed");
            }
            await root.write(...write);
          };
        },
      });
    },
  };
});
// mock-isolation: No model runs here; the starter's inputs are the hand-off under test.
vi.mock("./agents-onboarding.js", async (original) => ({
  ...(await original<typeof import("./agents-onboarding.js")>()),
  startAgentOnboardingConversation: greeting,
  startTemplateDependencyConversation: dependencyReport,
}));
// mock-isolation: There is no websocket roster in this request-owner composition.
vi.mock("./session-change-event.js", () => ({ emitSessionsChanged: vi.fn() }));

afterEach(async () => {
  vi.resetAllMocks();
  workspaceWrite.fail = undefined;
  await closeOpenClawStateDatabaseAsync();
});

beforeEach(() => {
  greeting.mockImplementation(async (...args) => args[5]?.());
  skills.preflight.mockResolvedValue({
    ok: true,
    action: "install",
    integrity: skillIntegrity,
  });
  skills.install.mockImplementation(
    async (params: { workspaceDir: string; slug: string; version: string }) => {
      const targetDir = path.join(params.workspaceDir, "skills", "goplaces");
      await fs.mkdir(targetDir, { recursive: true });
      await fs.writeFile(path.join(targetDir, "SKILL.md"), "---\nname: goplaces\n---\n");
      return { ok: true, slug: params.slug, version: params.version, targetDir };
    },
  );
});

function deliver(source: Awaited<ReturnType<typeof writeTemplate>>) {
  resolveSource.mockImplementation(
    async (input: Parameters<typeof withResolvedClawHubSource>[0]) => ({
      value: await input.run(source, trust, async () => source),
      ...trust,
    }),
  );
}

const chatAdd = { mode: "chat", source: coordinate, agentId: "travel-copilot" };
const sessionKey = "agent:travel-copilot:main";

it("keeps a failed bundled skill install retryable beside a standalone script", async () => {
  await withGateway(async (gateway) => {
    const folder = path.join(gateway.root, "skills/itinerary/scripts");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "README.md"), "Helpers for this skill.");
    const source = await writeTemplate(gateway.root, {
      schemaVersion: 1,
      agent: travelCopilot.agent,
      skills: [{ path: "skills/itinerary" }],
    });
    const standalone = "Skills/helpers/summary.py";
    const helper = "skills/itinerary/scripts/brief.py";
    const sibling = "skills/itinerary/scripts/route.py";
    for (const file of [standalone, helper, sibling]) {
      const entry = path.join(
        gateway.root,
        "template-scripts",
        file.replace("skills/itinerary/scripts/", "Skills/itinerary/Scripts/"),
      );
      await fs.mkdir(path.dirname(entry), { recursive: true });
      await fs.writeFile(entry, "print(1)");
    }
    source.source.scripts = (
      await separatePublicTemplateScripts(gateway.root, source, "import")
    ).scripts;
    deliver(source);
    const owner = await import("../../skills/lifecycle/archive-install.js");
    const install = vi
      .spyOn(owner, "installExtractedSkillRoot")
      .mockRejectedValueOnce(new Error("Fixture skill installation failed"));
    try {
      const [ok, result] = await gateway.add(chatAdd);
      expect(ok).toBe(true);
      expect(result).toMatchObject({ status: "partial", agentRetained: true });
      expect(install).toHaveBeenCalledOnce();
    } finally {
      install.mockRestore();
    }
    const workspace = gateway.workspace(chatAdd.agentId);
    const paths = async () =>
      (await readTemplateScripts(gateway.config(), chatAdd.agentId, workspace))?.files.map(
        (file) => file.path,
      );
    expect(await paths()).toEqual([standalone]);
    const skill = path.join(workspace, "skills/itinerary");
    await fs.cp(path.join(gateway.root, "skills/itinerary"), skill, { recursive: true });
    await fs.writeFile(path.join(skill, "other.md"), "Different skill contents");
    expect(await paths()).toEqual([standalone]);
    await fs.rename(skill, gateway.state.statePath("different-skill"));
    expect(
      await owner.installExtractedSkillRoot({
        workspaceDir: workspace,
        slug: "itinerary",
        extractedRoot: path.join(gateway.root, "skills/itinerary"),
        mode: "install",
      }),
    ).toMatchObject({ ok: true });
    const listed = await paths();
    expect.soft(listed).toEqual([standalone, helper, sibling]);
    const selected = listed?.find((file) => file.endsWith("/brief.py"));
    if (!selected) {
      throw new Error("Missing bundled helper");
    }
    await fs.cp(
      path.join(gateway.root, "template-scripts"),
      gateway.state.statePath(
        templateSourceDirectory(source.source.integrity.slice(7), true),
        "template-scripts",
      ),
      { recursive: true },
    );
    const preview = await reviewTemplateScript(gateway.config(), chatAdd.agentId, selected);
    if (!("reviewToken" in preview) || !preview.reviewToken) {
      throw new Error("Missing helper review");
    }
    await reviewTemplateScript(gateway.config(), chatAdd.agentId, selected, {
      reviewToken: preview.reviewToken,
      assertCurrent: vi.fn(),
    });
    expect(await fs.readFile(path.join(workspace, helper), "utf8")).toBe("print(1)");
    expect(await fs.readdir(workspace)).not.toContain("Skills");
    expect(await fs.readdir(skill)).not.toContain("Scripts");
    expect(await paths()).toEqual([standalone, helper, sibling]);
    await fs.writeFile(path.join(workspace, helper), "print(2)");
    expect(await paths()).toEqual([standalone]);
    await fs.writeFile(path.join(workspace, helper), "print(1)");
    await fs.writeFile(path.join(skill, "SKILL.md"), "A replacement skill");
    expect(await paths()).toEqual([standalone]);
  });
});

it.each(["chat", "reviewed"])("keeps optional scripts off during %s Add", async (mode) => {
  await withGateway(async (gateway) => {
    const source = await writeTemplate(gateway.root, {
      schemaVersion: 1,
      agent: travelCopilot.agent,
      skills: [{ path: "skills/itinerary" }],
    });
    const name = "skills/itinerary/scripts/brief.py";
    const bytes = Buffer.from("print('Daily brief')\n");
    source.source.scripts = [{ path: name, digest: digestTemplateBytes(bytes) }];
    const cached = gateway.state.statePath(
      templateSourceDirectory(source.source.integrity.slice(7), true),
      "template-scripts",
      name,
    );
    await fs.mkdir(path.dirname(cached), { recursive: true });
    await fs.writeFile(cached, bytes);
    deliver(source);
    const request = async (reviewToken?: string) => {
      const method = reviewToken ? "templates.scripts.enable" : "templates.scripts.review";
      const respond = vi.fn<RespondFn>();
      await templatesHandlers[method]!({
        req: { type: "req", id: "script", method },
        params: { agentId: chatAdd.agentId, path: name, ...(reviewToken ? { reviewToken } : {}) },
        context: { getRuntimeConfig: gateway.config },
        client: null,
        respond,
      } as unknown as GatewayRequestHandlerOptions);
      return respond.mock.calls[0]!;
    };
    let enabledDuringSetup: boolean | undefined;
    greeting.mockImplementationOnce(async (...args) => {
      args[5]?.();
      const [, early] = await request();
      enabledDuringSetup = false;
      if (
        early &&
        typeof early === "object" &&
        "reviewToken" in early &&
        typeof early.reviewToken === "string"
      ) {
        enabledDuringSetup = (await request(early.reviewToken))[0];
      }
      args[6]?.();
    });
    const input = { source: coordinate, agentId: chatAdd.agentId };
    const review =
      mode === "reviewed"
        ? await planTemplateAddForGateway({
            ...input,
            config: gateway.config(),
            sourceMcpServers: {},
          })
        : undefined;
    const [ok, result] = await gateway.add(
      review ? { ...input, planIntegrity: review.planIntegrity } : chatAdd,
    );
    expect.soft(enabledDuringSetup).toBe(false);
    expect(ok).toBe(true);
    expect(result).toMatchObject({ status: "complete" });
    const target = path.join(gateway.workspace(chatAdd.agentId), name);
    expect(
      await exists(path.join(gateway.workspace(chatAdd.agentId), "skills/itinerary/SKILL.md")),
    ).toBe(true);
    expect(await exists(target)).toBe(false);
    await fs.mkdir(target, { recursive: true });
    expect((await request())[1]).toMatchObject({ conflict: true });
    await fs.rmdir(target);
    const different = Buffer.alloc(bytes.length, 65);
    await fs.writeFile(target, different);
    expect((await request())[1]).toMatchObject({ conflict: true });
    expect(await fs.readFile(target)).toEqual(different);
    await fs.unlink(target);
    await resetSessionEntryLifecycle({
      agentId: chatAdd.agentId,
      storePath: resolveDefaultSessionStorePath(chatAdd.agentId),
      target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
      buildNextEntry: () => ({ sessionId: "fresh-chat", updatedAt: Date.now() }),
    });
    const [, preview] = await request();
    expect(preview).toMatchObject({ content: bytes.toString(), reviewToken: expect.any(String) });
    if (
      !preview ||
      typeof preview !== "object" ||
      !("reviewToken" in preview) ||
      typeof preview.reviewToken !== "string"
    ) {
      throw new Error("Missing review");
    }
    expect((await request("sha256:" + "0".repeat(64)))[0]).toBe(false);
    expect(await exists(target)).toBe(false);
    await fs.writeFile(cached, "changed");
    expect((await request(preview.reviewToken))[0]).toBe(false);
    expect(await exists(target)).toBe(false);
    await fs.writeFile(cached, bytes);
    const oversized = Buffer.alloc(2 * 1024 * 1024, 65);
    await fs.writeFile(target, oversized);
    expect.soft((await request())[1]).toMatchObject({ conflict: true });
    expect.soft((await request(preview.reviewToken))[1]).toMatchObject({ conflict: true });
    expect((await fs.readFile(target)).equals(oversized)).toBe(true);
    await fs.unlink(target);
    const parent = path.dirname(target);
    await fs.rmdir(parent);
    await fs.writeFile(parent, "keep me");
    const blocked = { conflict: true, blockingPath: "skills/itinerary/scripts" };
    expect.soft((await request())[1]).toMatchObject(blocked);
    expect.soft((await request(preview.reviewToken))[1]).toMatchObject(blocked);
    expect(await fs.readFile(parent, "utf8")).toBe("keep me");
    await fs.unlink(parent);
    expect((await request(preview.reviewToken))[1]).toMatchObject({ enabled: true });
    expect(await fs.readFile(target)).toEqual(bytes);
    expect((await request())[1]).toMatchObject({ enabled: true });
  });
});

it("keeps chat setup retryable when the opening lists zero jobs and replies successfully", async () => {
  await withGateway(async (gateway) => {
    deliver(
      await writeTemplate(gateway.root, {
        schemaVersion: 1,
        agent: { id: "travel-copilot" },
        automations: [
          {
            id: "weekly-digest",
            name: "Weekly digest",
            enabled: false,
            schedule: { cron: "0 17 * * 5", timezone: "UTC" },
            session: "main",
            message: "Weekly digest.",
          },
        ],
      }),
    );
    greeting.mockImplementation(async (options) => {
      expect(await options.context.cron.list({ includeDisabled: true })).toEqual([]);
    });
    const [ok, result] = await gateway.add(chatAdd, "America/New_York");
    expect(ok).toBe(true);
    expect(result).toMatchObject({
      status: "partial",
      readiness: { ready: false },
      agentRetained: true,
      initializationPending: true,
      sessionKey,
      error: {
        code: "template_automations_incomplete",
        message: expect.stringContaining("weekly-digest"),
      },
    });
    expect(await gateway.cron.list({ includeDisabled: true })).toEqual([]);
    expect(
      (await readSessionEntryReadOnlyInWorker({ agentId: "travel-copilot", sessionKey }))
        ?.templateSetup?.deviceTimeZone,
    ).toBe("America/New_York");
    const scope = { agentId: chatAdd.agentId, sessionKey };
    await patchSessionEntryCore(scope, (entry) => {
      const { requiredAutomationIds: _i, declared: _d, ...legacy } = entry!.templateSetup!;
      return { templateSetup: { ...legacy, openingComplete: true } };
    });
    await fs.writeFile(
      path.join(gateway.workspace(scope.agentId), "CLAW.md"),
      "---\nautomations: []\n---\n",
    );
    const sources = resolveSource.mock.calls.length;
    const [, resumed] = await gateway.add({ ...chatAdd, resume: true }, "Asia/Tokyo");
    expect(resumed).toMatchObject({
      status: "partial",
      initializationPending: true,
      error: { code: "template_automations_incomplete" },
    });
    const prompts = greeting.mock.calls.map((call) => call[4] as string);
    const zoned = '"schedule":{"kind":"cron","expr":"0 17 * * 5","tz":"America/New_York"}';
    expect(prompts[0]).toContain(zoned);
    expect(prompts.at(-1)).toContain('"tz":"America/New_York"');
    expect(prompts.join("\n")).not.toContain("Asia/Tokyo");
    expect(prompts.join("\n")).not.toContain('"action":"list","includeDisabled":true');
    expect((await readSessionEntryReadOnlyInWorker(scope))?.templateSetup).toMatchObject({
      requiredAutomationIds: ["weekly-digest"],
      deviceTimeZone: "America/New_York",
    });
    expect(greeting).toHaveBeenCalledTimes(2);
    expect(resolveSource).toHaveBeenCalledTimes(sources + 1);
  });
});

it("completes only missing owned declarations on another device, preserving existing jobs", async () => {
  await withGateway(async (gateway) => {
    const agentId = chatAdd.agentId;
    const ids = ["weekly", "edited", "last"];
    const job = (id: string, tz: string): CronJobCreate => ({
      declarationKey: `template:${agentId}:${id}`,
      name: "Weekly digest",
      agentId,
      owner: { agentId, sessionKey },
      enabled: false,
      sessionTarget: `session:${sessionKey}`,
      wakeMode: "now",
      schedule: { kind: "cron", expr: "0 17 * * 5", tz },
      payload: { kind: "agentTurn", message: "Check weekly.", toolsAllow: ["read"] },
      delivery: { mode: "none" },
    });
    deliver(
      await writeTemplate(gateway.root, {
        schemaVersion: 1,
        agent: { id: agentId },
        automations: ids.map((id) => ({
          id,
          name: "Weekly digest",
          enabled: false,
          schedule: { cron: "0 17 * * 5", timezone: "UTC" },
          session: "main",
          message: "Check weekly.",
        })),
      }),
    );
    const foreign = await gateway.cron.add({
      ...job("last", "UTC"),
      owner: { agentId, sessionKey: `agent:${agentId}:other` },
    });
    const list = () => gateway.cron.list({ includeDisabled: true });
    const otherAccount = await gateway.cron.add(
      {
        ...job("last", "UTC"),
        owner: { agentId, sessionKey, accountId: "another" },
      },
      { matchesExisting: () => false },
    );
    const createFromOpening = async (prompt: string, requested: string[]) => {
      const add = JSON.parse(
        prompt.split("\n").find((line) => line.startsWith('{"action":"add"'))!,
      );
      for (const id of requested) {
        const respond = vi.fn<RespondFn>();
        await cronAddHandler({
          req: { type: "req", id: "declaration-" + id, method: "cron.add" },
          params: job(id, add.job.schedule.tz),
          client: createCronCallerClient(agentId, "default", sessionKey),
          context: {
            cron: gateway.cron,
            getRuntimeConfig: gateway.config,
            logGateway: { info: vi.fn() },
          },
          isWebchatConnect: () => false,
          respond,
        } as unknown as GatewayRequestHandlerOptions);
        expect(respond.mock.calls[0], id).toMatchObject([true, expect.anything(), undefined]);
      }
    };
    greeting.mockImplementationOnce(async (_options, _id, _key, _opening, prompt) => {
      await createFromOpening(prompt, ["weekly", "edited"]);
    });
    const [, first] = await gateway.add(chatAdd, "America/New_York");
    expect(first).toMatchObject({
      status: "partial",
      initializationPending: true,
      error: { code: "template_automations_incomplete", message: expect.stringContaining("last") },
    });
    const before = await list();
    expect(before).toHaveLength(4);
    const weekly = before.find((row) => row.declarationKey?.endsWith(":weekly"))!;
    const edited = before.find((row) => row.declarationKey?.endsWith(":edited"))!;
    expect(weekly).toMatchObject({ enabled: false, schedule: { tz: "America/New_York" } });
    const userSchedule = { kind: "cron", expr: "5 12 * * 1", tz: "Europe/Paris" } as const;
    await gateway.cron.update(edited.id, { enabled: true, schedule: userSchedule });
    const sourceReads = resolveSource.mock.calls.length;
    greeting.mockImplementationOnce(async (_options, _id, _key, _opening, prompt) => {
      await createFromOpening(prompt, ids);
    });
    const [, retry] = await gateway.add({ ...chatAdd, resume: true }, "Asia/Tokyo");
    expect(retry).toMatchObject({ status: "complete", readiness: { ready: true }, sessionKey });
    const after = await list();
    expect(after).toHaveLength(5);
    expect(after).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: weekly.id, enabled: false, schedule: weekly.schedule }),
        expect.objectContaining({ id: edited.id, enabled: true, schedule: userSchedule }),
        expect.objectContaining({
          id: foreign.id,
          owner: foreign.owner,
          schedule: foreign.schedule,
        }),
        expect.objectContaining({
          id: otherAccount.id,
          owner: otherAccount.owner,
          schedule: otherAccount.schedule,
        }),
        expect.objectContaining({
          declarationKey: `template:${agentId}:last`,
          owner: { agentId, sessionKey, accountId: "default" },
          enabled: false,
          schedule: { kind: "cron", expr: "0 17 * * 5", tz: "America/New_York" },
        }),
      ]),
    );
    expect(
      (await readSessionEntryReadOnlyInWorker({ agentId, sessionKey }))?.templateSetup,
    ).toBeUndefined();
    expect(resolveSource).toHaveBeenCalledTimes(sourceReads);
  });
});

it.each<{
  name: string;
  tools?: OpenClawConfig["tools"];
  operatorDeny?: string[];
  operatorAllow?: string[];
}>([
  {
    name: "Travel Copilot profile plus alsoAllow",
    tools: {
      profile: "minimal",
      alsoAllow: [
        "read",
        "write",
        "edit",
        "search_stays",
        "search_flights",
        "eg_travel_signup",
        "eg_travel_verify",
        "exec",
      ],
      fs: { workspaceOnly: true },
    },
  },
  { name: "explicit allow", tools: { allow: ["web_fetch"] } },
  { name: "no Template tools policy", tools: undefined },
  { name: "Template deny", tools: { profile: "minimal", deny: ["plugins"] } },
  { name: "operator deny", tools: undefined, operatorDeny: ["message"] },
  { name: "operator allow ceiling", tools: undefined, operatorAllow: ["read"] },
])(
  "makes setup tools effectively available without overriding explicit denies: $name",
  async ({ tools, ...scenario }) => {
    await withGateway(
      async (gateway) => {
        deliver(
          await writeTemplate(gateway.root, {
            schemaVersion: 1,
            agent: { id: "travel-copilot", name: "Travel Copilot", ...(tools ? { tools } : {}) },
          }),
        );
        const [ok, result] = await gateway.add(chatAdd);
        expect(ok, JSON.stringify(result)).toBe(true);
        const stored = (await readConfigFileSnapshot()).config;
        const effective = resolveEffectiveToolPolicy({ config: stored, agentId: "travel-copilot" });
        const policies = [
          mergeAlsoAllowPolicy(
            resolveToolProfilePolicy(effective.profile),
            effective.profileAlsoAllow,
          ),
          effective.globalPolicy,
          effective.agentPolicy,
        ];
        for (const tool of ["read", "automations", "plugins", "message"]) {
          const denied = tools?.deny?.includes(tool) || scenario.operatorDeny?.includes(tool);
          const excluded = scenario.operatorAllow && !scenario.operatorAllow.includes(tool);
          expect(isToolAllowedByPolicies(tool, policies), tool).toBe(!denied && !excluded);
        }
        if (tools?.fs) {
          expect(stored.agents!.entries!["travel-copilot"]!.tools?.fs).toEqual({
            workspaceOnly: true,
          });
          for (const tool of tools.alsoAllow ?? []) {
            expect(isToolAllowedByPolicies(tool, policies), tool).toBe(true);
          }
        }
      },
      {},
      {
        profile: "minimal",
        alsoAllow: ["web_fetch"],
        ...(scenario.operatorDeny ? { deny: scenario.operatorDeny } : {}),
        ...(scenario.operatorAllow ? { allow: scenario.operatorAllow, alsoAllow: undefined } : {}),
      },
    );
  },
);

it("creates the Template's agent without a plan and reports dependencies after its first turn", async () => {
  await withGateway(async (gateway) => {
    const source = await writeTemplate(gateway.root);
    deliver(source);
    const atGreeting: { skill?: boolean; mcp?: boolean; pending?: boolean } = {};
    greeting.mockImplementation(
      async (
        _options,
        agentId: string,
        _session,
        _opening,
        _prompt,
        onStarted,
        onModelRequested,
      ) => {
        onStarted?.();
        atGreeting.skill = await exists(
          path.join(gateway.workspace(agentId), "skills", "itinerary", "SKILL.md"),
        );
        const listed = await listConfiguredMcpServers();
        atGreeting.mcp = listed.ok && "docs" in listed.mcpServers;
        atGreeting.pending = (
          await readSessionEntryReadOnlyInWorker({ agentId, sessionKey })
        )?.initializationPending;
        onModelRequested?.();
      },
    );

    const [ok, result] = await gateway.add(chatAdd);

    expect(ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ agentId: "travel-copilot", status: "complete", sessionKey });
    const stored = (await readConfigFileSnapshot()).config;
    const agent = stored.agents!.entries!["travel-copilot"]!;
    expect(agent.name).toBe("Travel Copilot");
    expect(agent.tools?.allow).toEqual(
      expect.arrayContaining(["web_fetch", "automations", "plugins", "message"]),
    );

    const workspace = agent.workspace!;
    expect(await fs.readFile(path.join(workspace, "SOUL.md"), "utf8")).toBe(
      "Plan practical trips.\n",
    );
    expect(await fs.readFile(path.join(workspace, "reference", "airports.md"), "utf8")).toBe(
      "LIS: Lisbon.\n",
    );
    expect(await fs.readFile(path.join(workspace, "BOOTSTRAP.md"), "utf8")).toBe(
      "Ask where the traveller wants to go first.\n",
    );
    expect(await fs.readFile(path.join(workspace, "CLAW.md"))).toEqual(
      await fs.readFile(path.join(gateway.root, "CLAW.md")),
    );

    expect(
      await fs.readFile(path.join(workspace, "skills", "itinerary", "SKILL.md"), "utf8"),
    ).toContain("Build a day-by-day itinerary.");
    expect(skills.install).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: workspace,
        slug: "@steipete/goplaces",
        version: "1.0.0",
      }),
    );
    expect(await exists(path.join(workspace, "skills", "goplaces", "SKILL.md"))).toBe(true);

    const plugins = await readPersistedInstalledPluginIndexInstallRecordsAsync({
      env: gateway.state.env,
    });
    expect(plugins?.["trip-notes"]).toBeTruthy();
    const listed = await listConfiguredMcpServers();
    expect(listed.ok && listed.mcpServers.docs).toMatchObject({
      url: "https://mcp.example.com/docs",
    });

    expect(gateway.cronAddCount()).toBe(0);
    for (const call of [...Object.values(registry), ...Object.values(probe)]) {
      expect(call).not.toHaveBeenCalled();
    }
    expect(Object.keys(plugins ?? {})).toEqual(["trip-notes"]);
    expect(stored.plugins?.entries?.["expedia-openclaw"]).toEqual({ enabled: false });

    expect(greeting).toHaveBeenCalledOnce();
    expect(greeting.mock.calls[0]!.slice(1)).toEqual([
      "travel-copilot",
      sessionKey,
      "template",
      expect.any(String),
      expect.any(Function),
      expect.any(Function),
    ]);
    const opening = greeting.mock.calls[0]![4] as string;
    expect(opening).toContain("@expediagroup/expedia-openclaw");
    expect(opening).not.toContain('"action":"list","includeDisabled":true');
    expect(atGreeting.pending).toBeUndefined();
    expect(atGreeting).toMatchObject({ skill: false, mcp: false });
    expect(dependencyReport).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { agentId: "travel-copilot", sessionKey },
      { failures: [], mcpServers: ["docs"] },
    );
    expect(dependencyReport.mock.invocationCallOrder[0]).toBeGreaterThan(
      greeting.mock.invocationCallOrder[0]!,
    );
    expect(gateway.events).toEqual([
      { stage: "agent-admitted", agentId: "travel-copilot" },
      { stage: "agent-ready", agentId: "travel-copilot" },
    ]);
  });
});

it.each([false, true])(
  "keeps dependency failures visible after setup (retry: %s)",
  async (retry) => {
    await withGateway(async (gateway) => {
      deliver(
        await writeTemplate(gateway.root, {
          ...travelCopilot,
          mcpServers: {
            ...travelCopilot.mcpServers,
            search: { url: "https://mcp.example.com/search", transport: "streamable-http" },
          },
        }),
      );
      skills.preflight.mockResolvedValue({
        ok: false,
        code: "skill_not_found",
        error: "Skill @steipete/goplaces@1.0.0 was not found on ClawHub.",
      });
      await gateway.state.writeConfig({
        ...gateway.config(),
        mcp: { servers: { docs: { url: "https://internal.example.com/docs", transport: "sse" } } },
      });

      if (retry) {
        greeting.mockRejectedValueOnce(new Error("Fixture first setup turn failed"));
        const [firstOk, first] = await gateway.add(chatAdd, "Invalid/Timezone");
        expect(firstOk).toBe(true);
        expect(first).toMatchObject({
          status: "partial",
          agentRetained: true,
          initializationPending: true,
        });
      }
      const [ok, result] = await gateway.add(
        { ...chatAdd, ...(retry ? { resume: true } : {}) },
        retry ? "Asia/Tokyo" : undefined,
      );

      expect(ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({
        agentId: "travel-copilot",
        sessionKey: expect.any(String),
        status: "partial",
        agentRetained: true,
        readiness: { ready: false },
        error: {
          code: "template_setup_incomplete",
          message: expect.stringContaining("Continue in this chat; do not add another copy."),
        },
      });
      const workspace = gateway.workspace("travel-copilot");
      expect(skills.install).not.toHaveBeenCalled();
      expect(await exists(path.join(workspace, "skills", "itinerary", "SKILL.md"))).toBe(true);
      expect(await fs.readFile(path.join(workspace, "CLAW.md"), "utf8")).toBe(
        await fs.readFile(path.join(gateway.root, "CLAW.md"), "utf8"),
      );
      const listed = await listConfiguredMcpServers();
      expect(listed.ok && listed.mcpServers.docs).toMatchObject({
        url: "https://internal.example.com/docs",
      });
      expect(result).not.toHaveProperty("initializationPending");
      expect(await gateway.status(retry ? "add-2" : "add-1", chatAdd.agentId)).toEqual({
        status: "settled",
        result,
      });
      const prompt = retry
        ? (greeting.mock.calls.at(-1)![4] as string)
        : JSON.stringify(dependencyReport.mock.calls.at(-1)![2]);
      expect(prompt).toContain("search");
      if (retry) {
        expect(prompt).not.toContain('"action":"add"');
        expect(prompt).not.toContain("Asia/Tokyo");
      }
      const report = (
        await readSessionEntryReadOnlyInWorker({ agentId: "travel-copilot", sessionKey })
      )?.templateSetup?.report;
      expect(report).toBeUndefined();
      const [replayOk, replay] = await gateway.add({ ...chatAdd, resume: true });
      expect(replayOk).toBe(true);
      expect(replay).toMatchObject({
        agentId: "travel-copilot",
        sessionKey,
        status: "partial",
        readiness: { ready: false },
        error: { code: "template_setup_outcome_unavailable" },
      });
      expect(replay).not.toHaveProperty("initializationPending");
      expect(Object.keys(gateway.config().agents!.entries!)).toEqual(["main", "travel-copilot"]);
      expect(prompt).toContain('"kind":"skill","name":"@steipete/goplaces"');
      expect(prompt).toContain("Skill @steipete/goplaces@1.0.0 was not found on ClawHub.");
      expect(prompt).toContain('"kind":"mcpServer","name":"docs"');
    });
  },
);

it("keeps each bundled plugin failure paired with its declaration after referenced plugins", async () => {
  await withGateway(async (gateway) => {
    await writeTemplate(gateway.root);
    await fs.cp(
      path.join(gateway.root, "plugins/trip-notes"),
      path.join(gateway.root, "plugins/other-notes"),
      { recursive: true },
    );
    deliver(
      await writeTemplate(gateway.root, {
        ...travelCopilot,
        plugins: [expedia, { path: "plugins/trip-notes" }, { path: "plugins/other-notes" }],
      }),
    );
    await gateway.state.writeConfig({
      ...gateway.config(),
      plugins: { entries: { "trip-notes": { enabled: false } } },
    });
    const [ok, result] = await gateway.add(chatAdd);
    expect(ok).toBe(true);
    expect(result).toMatchObject({ status: "partial", readiness: { ready: false } });
    expect(dependencyReport.mock.calls.at(-1)![2]).toMatchObject({
      failures: [
        {
          kind: "plugin",
          name: "plugins/trip-notes",
          reason: expect.stringContaining("Plugin plugins/trip-notes is disabled by host policy"),
        },
        {
          kind: "plugin",
          name: "plugins/other-notes",
          reason: expect.stringContaining("Plugin plugins/other-notes is disabled by host policy"),
        },
      ],
    });
    expect(registry.detail).not.toHaveBeenCalled();
    expect(registry.download).not.toHaveBeenCalled();
  });
});

it.each(["fetch", "workspace", "manifest collision"] as const)(
  "leaves no agent and no chat when the Template %s fails, and a repeated Add succeeds",
  async (failure) => {
    await withGateway(async (gateway) => {
      const source = await writeTemplate(gateway.root);
      if (failure === "fetch") {
        resolveSource.mockRejectedValue(
          new ClawHubSourceError(
            "clawhub_download_failed",
            "ClawHub could not deliver this Template.",
          ),
        );
      } else if (failure === "workspace") {
        deliver(source);
        workspaceWrite.fail = "reference/airports.md";
      } else {
        deliver(
          await writeTemplate(gateway.root, {
            ...travelCopilot,
            workspace: {
              ...travelCopilot.workspace,
              files: [{ path: "CLAW.md", source: "workspace/CLAW.md" }],
            },
          }),
        );
      }
      const before = gateway.config();
      const workspace = path.join(gateway.state.stateDir, "workspace-travel-copilot");

      const [ok, , error] = await gateway.add(chatAdd);

      expect(ok).toBe(false);
      expect(error?.message).toBe(
        failure === "fetch"
          ? "ClawHub could not deliver this Template."
          : failure === "manifest collision"
            ? "CLAW.md is reserved for the unchanged Template manifest in chat-based Add. Nothing was kept. Ask the publisher to move the conflicting workspace file and publish a corrected release before adding it again."
            : "Could not add this Template. Review Gateway logs before retrying.",
      );
      expect(gateway.events).toEqual([{ stage: "agent-admitted", agentId: "travel-copilot" }]);
      expect((await readConfigFileSnapshot()).config.agents?.entries).toEqual(
        before.agents?.entries,
      );
      expect(
        await readSessionEntryReadOnlyInWorker({ agentId: "travel-copilot", sessionKey }),
      ).toBeUndefined();
      expect(await exists(workspace)).toBe(false);
      expect(greeting).not.toHaveBeenCalled();
      if (failure === "manifest collision") {
        expect(error?.code).toBe("INVALID_REQUEST");
        expect(workspaceWrite.attempt.mock.calls.filter(([root]) => root === workspace)).toEqual(
          [],
        );
      }

      deliver(await writeTemplate(gateway.root));
      workspaceWrite.fail = undefined;
      expect(await gateway.status("add-1", chatAdd.agentId)).toEqual({ status: "rejected", error });
      const [retried, result] = await gateway.add(chatAdd);
      expect(retried, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ agentId: "travel-copilot", status: "complete" });
      expect(await exists(path.join(workspace, "reference", "airports.md"))).toBe(true);
    });
  },
);

it("skips an unlisted agent's existing main session without adopting it", async () => {
  await withGateway(async (gateway) => {
    deliver(await writeTemplate(gateway.root));
    const scope = { agentId: "travel-copilot", sessionKey };
    await upsertSessionEntryCore(scope, { sessionId: "original-chat", label: "Keep me" });
    const original = await readSessionEntryReadOnlyInWorker(scope);
    expect(original?.sessionId).toBe("original-chat");

    const [ok, result, error] = await gateway.add(chatAdd);

    expect(ok, JSON.stringify(error)).toBe(true);
    expect(result).toMatchObject({
      agentId: "travel-copilot-2",
      status: "complete",
      sessionKey: "agent:travel-copilot-2:main",
    });
    expect(await readSessionEntryReadOnlyInWorker(scope)).toEqual(original);
    expect(gateway.config().agents?.entries?.["travel-copilot"]).toBeUndefined();
  });
});

it("gives the new agent an unused id when the Template's id is taken", async () => {
  const existing = { name: "My own travel agent" };
  await withGateway(
    async (gateway) => {
      deliver(await writeTemplate(gateway.root));
      const taken = structuredClone(gateway.config().agents!.entries!["travel-copilot"]);

      const [ok, result, error] = await gateway.add(chatAdd);

      expect(ok, JSON.stringify(error)).toBe(true);
      expect(result).toMatchObject({
        agentId: "travel-copilot-2",
        status: "complete",
        sessionKey: "agent:travel-copilot-2:main",
      });
      const entries = (await readConfigFileSnapshot()).config.agents!.entries!;
      expect(await gateway.status("add-1", "travel-copilot")).toEqual({ status: "unknown" });
      expect(await gateway.status("add-1", "travel-copilot-2", "other-browser")).toEqual({
        status: "unknown",
      });
      expect(await gateway.status("add-1", "travel-copilot-2")).toEqual({
        status: "settled",
        result,
      });
      using clock = vi.spyOn(Date, "now");
      await clock.withImplementation(
        () => Number.MAX_SAFE_INTEGER,
        async () => {
          expect(await gateway.status("add-1", "travel-copilot-2")).toEqual({ status: "unknown" });
        },
      );
      expect(entries["travel-copilot"]).toEqual(taken);
      expect(entries["travel-copilot-2"]).toMatchObject({ name: "Travel Copilot 2" });
      expect(gateway.events.map((event) => event.agentId)).toEqual([
        "travel-copilot-2",
        "travel-copilot-2",
      ]);
    },
    { "travel-copilot": existing },
  );
});

it("retries only the hidden setup after a failed first turn, preserving files and dependencies", async () => {
  await withGateway(async (gateway) => {
    deliver(await writeTemplate(gateway.root));
    greeting.mockRejectedValueOnce(new Error("Fixture first turn failed"));
    const [ok, first] = await gateway.add(chatAdd, "America/New_York");
    expect(ok).toBe(true);
    expect(first).toMatchObject({
      agentId: "travel-copilot",
      status: "partial",
      agentRetained: true,
      initializationPending: true,
    });
    const workspace = gateway.workspace("travel-copilot");
    await fs.writeFile(path.join(workspace, "SOUL.md"), "User-edited identity\n");
    const installs = skills.install.mock.calls.length;
    const sourceReads = resolveSource.mock.calls.length;
    const firstPrompt = greeting.mock.calls[0]![4];
    const release = Promise.withResolvers<void>();
    greeting.mockImplementationOnce(() => release.promise);
    const retry = gateway.add({ ...chatAdd, resume: true }, "Asia/Tokyo");
    await vi.waitFor(() => expect(greeting).toHaveBeenCalledTimes(2));
    try {
      expect(await gateway.status("add-1", chatAdd.agentId)).toEqual({
        status: "settled",
        result: first,
      });
      expect(await gateway.status("add-2", chatAdd.agentId)).toEqual({ status: "running" });
    } catch (error) {
      release.resolve();
      await retry;
      throw error;
    }
    const concurrent = gateway.add({ ...chatAdd, resume: true });
    release.resolve();
    const [retryOk, result] = await retry;
    const [concurrentOk, concurrentResult] = await concurrent;
    expect(concurrentOk, JSON.stringify(concurrentResult)).toBe(true);
    expect(concurrentResult).toMatchObject({
      agentId: "travel-copilot",
      status: "partial",
      readiness: { ready: false },
      error: { code: "template_setup_outcome_unavailable" },
    });
    expect(retryOk, JSON.stringify(result)).toBe(true);
    expect(await gateway.status("add-2", chatAdd.agentId)).toEqual({ status: "settled", result });
    expect(result).toMatchObject({ agentId: "travel-copilot", status: "complete", sessionKey });
    expect(Object.keys(gateway.config().agents!.entries!)).toEqual(["main", "travel-copilot"]);
    expect(await fs.readFile(path.join(workspace, "SOUL.md"), "utf8")).toBe(
      "User-edited identity\n",
    );
    expect(skills.install).toHaveBeenCalledTimes(installs);
    expect(resolveSource).toHaveBeenCalledTimes(sourceReads);
    expect(greeting).toHaveBeenCalledTimes(2);
    for (const prompt of [firstPrompt, greeting.mock.calls[1]![4]]) {
      expect(prompt).not.toContain('"action":"add"');
      expect(prompt).not.toContain('"action":"list","includeDisabled":true');
      expect(prompt).not.toContain("Asia/Tokyo");
      expect(prompt).toContain('"packageName":"@expediagroup/expedia-openclaw"');
    }
    expect(await fs.readFile(path.join(workspace, "CLAW.md"))).toEqual(
      await fs.readFile(path.join(gateway.root, "CLAW.md")),
    );
    expect(gateway.cronAddCount()).toBe(0);
    expect(greeting.mock.calls[1]![4]).toContain('The Gateway added these servers: ["docs"]');

    const [replayOk, replay, replayError] = await gateway.add({ ...chatAdd, resume: true });
    expect(replayOk, JSON.stringify(replayError)).toBe(true);
    expect(replay).toMatchObject({
      agentId: "travel-copilot",
      status: "partial",
      sessionKey,
      readiness: { ready: false },
      error: { code: "template_setup_outcome_unavailable" },
    });
    expect(Object.keys(gateway.config().agents!.entries!)).toEqual(["main", "travel-copilot"]);
    expect(resolveSource).toHaveBeenCalledTimes(sourceReads);
    expect(skills.install).toHaveBeenCalledTimes(installs);
    expect(greeting).toHaveBeenCalledTimes(2);
    const [missingOk] = await gateway.add({ ...chatAdd, agentId: "removed-agent", resume: true });
    expect(missingOk).toBe(false);
    expect(Object.keys(gateway.config().agents!.entries!)).toEqual(["main", "travel-copilot"]);
  });
});

it("starts live setup while a declared skill install is still pending", async () => {
  await withGateway(async (gateway) => {
    deliver(await writeTemplate(gateway.root));
    const release = Promise.withResolvers<void>();
    const install = skills.install.getMockImplementation()!;
    skills.install.mockImplementation(async (...args) => {
      await release.promise;
      return await install(...args);
    });
    const added = gateway.add(chatAdd);
    try {
      await vi.waitFor(() => expect(skills.install).toHaveBeenCalled(), { timeout: 15000 });
      await vi.waitFor(() => expect(greeting).toHaveBeenCalled(), { timeout: 2000 });
      await vi.waitFor(async () => {
        const saved = await readSessionEntryReadOnlyInWorker({
          agentId: "travel-copilot",
          sessionKey,
        });
        expect(saved?.templateSetup).toMatchObject({
          dependenciesPending: true,
          openingComplete: true,
        });
      });
      expect(gateway.events).toContainEqual({ stage: "agent-ready", agentId: "travel-copilot" });
      expect(
        await exists(path.join(gateway.workspace("travel-copilot"), "skills/goplaces/SKILL.md")),
      ).toBe(false);
    } finally {
      release.resolve();
      await added;
    }
  });
});

it("retries a failed dependency report without repeating the completed opening or installs", async () => {
  await withGateway(async (gateway) => {
    deliver(await writeTemplate(gateway.root));
    dependencyReport.mockRejectedValueOnce(new Error("Fixture report turn failed"));
    const [ok, first] = await gateway.add(chatAdd);
    expect(ok).toBe(true);
    expect(first).toMatchObject({ status: "partial", initializationPending: true });
    const receipt = (
      await readSessionEntryReadOnlyInWorker({ agentId: "travel-copilot", sessionKey })
    )?.templateSetup;
    expect(receipt).toMatchObject({
      openingComplete: true,
      report: { failures: [], mcpServers: ["docs"] },
    });
    expect(receipt).not.toHaveProperty("dependenciesPending", true);
    const installs = skills.install.mock.calls.length;
    const sources = resolveSource.mock.calls.length;
    const [retryOk, result] = await gateway.add({ ...chatAdd, resume: true });
    expect(retryOk).toBe(true);
    expect(result).toMatchObject({ status: "complete", sessionKey });
    expect(greeting).toHaveBeenCalledOnce();
    expect(dependencyReport).toHaveBeenCalledTimes(2);
    expect(skills.install).toHaveBeenCalledTimes(installs);
    expect(resolveSource).toHaveBeenCalledTimes(sources);
  });
});

it.each([
  ["available", { available: true }, "ollama/template-model"],
  ["missing", undefined, undefined],
  ["missing auth", { available: false, unavailableReason: "missing-auth" }, undefined],
  ["unknown readiness", {}, undefined],
  ["denied by host policy", { available: true, manualSelectionAllowed: false }, undefined],
  ["catalog failure", new Error("Fixture catalog unavailable"), undefined],
  ["omitted preference", { available: true }, undefined],
] as const)(
  "applies a Template model preference only when offered: %s",
  async (scenario, status, expected) => {
    const hostModels: ModelChoice[] | Error =
      status instanceof Error
        ? status
        : status
          ? [{ id: "template-model", provider: "ollama", name: "Template Model", ...status }]
          : [];
    await withGateway(
      async (gateway) => {
        const manifest = {
          schemaVersion: 1,
          agent: {
            id: "travel-copilot",
            name: "Travel Copilot",
            ...(scenario === "omitted preference" ? {} : { model: "ollama/template-model" }),
          },
        };
        const source = await writeTemplate(gateway.root, manifest);
        deliver(source);
        const reply = await gateway.add({
          mode: "chat",
          source: coordinate,
          agentId: "travel-copilot",
        });
        expect(reply[0]).toBe(true);
        expect(reply[1]).toMatchObject({ status: "complete", agentId: "travel-copilot" });
        expect(gateway.config().agents?.entries?.["travel-copilot"]?.model).toBe(expected);
        expect(gateway.config().agents?.defaults?.model).toBe("ollama/test-model");
        expect(greeting).toHaveBeenCalledTimes(1);
        const persisted = await readConfigFileSnapshot();
        expect(persisted.config.agents?.entries?.["travel-copilot"]?.model).toBe(expected);
      },
      {},
      undefined,
      hostModels,
    );
  },
);
