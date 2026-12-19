import { afterEach, expect, it, vi } from "vitest";
import * as execApprovals from "../infra/exec-approvals.js";
import * as updateStatusState from "../infra/update-status-state.js";
import * as egressProxy from "../secrets/egress-proxy/registry.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import * as durableExec from "./bash-process-durable.js";
import {
  buildRuntimeContextCustomMessage,
  buildSystemUpdateMessage,
} from "./embedded-agent-runner/run/runtime-context-prompt.js";
import { resolveAgentHarnessBeforePromptBuildResult } from "./harness/prompt-compaction-hook-helpers.js";
import { projectRuntimeContextFragments } from "./internal-runtime-context.js";
import type { MediaGenerationOperation } from "./media-generation-activity.js";
import * as mediaActivity from "./media-generation-activity.js";
import {
  buildRuntimeFactsContext,
  omitCarriedSnapshots,
  pendingUpdateExecHint,
} from "./runtime-facts-prompt.js";

const params = {
  capabilityToolNames: new Set(["exec"]),
  agentId: "main",
  cfg: {},
};
const fact = (text: string) => ({ kind: "conversation-data", text });
const temporal = fact(expect.stringContaining("## Temporal Context\n"));
const context = (text: string) => [fact(text), temporal];
const media = (...lines: string[]) => context(["## Media Generation Tasks", ...lines].join("\n"));
const mediaParams = {
  ...params,
  sessionKey: "agent:main:media",
  executionHost: false,
  capabilityToolNames: new Set(["image_generate", "music_generate", "video_generate"]),
};
const approvals = (agents: execApprovals.ExecApprovalsFile["agents"]) => {
  const file = { version: 1, agents } satisfies execApprovals.ExecApprovalsFile;
  vi.spyOn(execApprovals, "loadExecApprovalsReadOnlyAsync").mockImplementation(async () => file);
  return file;
};
const build = async (input: Parameters<typeof buildRuntimeFactsContext>[0] = params) =>
  (await buildRuntimeFactsContext(input)).at(0)?.text;
async function expectContext(
  input: Parameters<typeof buildRuntimeFactsContext>[0],
  expected: unknown = [temporal],
) {
  expect(await buildRuntimeFactsContext(input)).toEqual(expected);
}
afterEach(() => vi.restoreAllMocks());

it.each([false, true])("refreshes date and timezone; session_status=%s", async (status) => {
  const clock = vi.spyOn(Date, "now");
  const cfg = { agents: { defaults: { userTimezone: "America/Los_Angeles" } } };
  const input = {
    ...params,
    cfg,
    executionHost: false,
    capabilityToolNames: new Set(status ? ["session_status"] : []),
  };
  for (const [time, zone, date] of [
    ["2026-09-01T06:59:59Z", "America/Los_Angeles", "2026-08-31"],
    ["2026-09-01T07:00:00Z", "America/Los_Angeles", "2026-09-01"],
    ["2026-09-01T07:00:00Z", "Pacific/Honolulu", "2026-08-31"],
  ] as const) {
    clock.mockReturnValue(Date.parse(time));
    cfg.agents.defaults.userTimezone = zone;
    const facts = await buildRuntimeFactsContext(input);
    expect(facts).toEqual([
      fact(
        expect.stringContaining(`## Temporal Context\nCurrent date: ${date}\nTime zone: ${zone}`),
      ),
    ]);
    expect(facts[0]?.text.includes("`session_status`")).toBe(status);
  }
});
it("scopes, sorts and refreshes executable hints", () =>
  withMockedPlatform("win32", async () => {
    const main = { allowlist: [{ pattern: "C:\\Tools\\z.exe", argPattern: "--version" }] };
    const file = approvals({
      main,
      "*": { allowlist: [{ pattern: "C:\\Tools\\a.exe" }] },
      other: { allowlist: [{ pattern: "C:\\Private\\other.exe" }] },
    });
    const before = await build();
    expect(before).toContain(
      "C:\\Tools\\a.exe (any arguments)\n  C:\\Tools\\z.exe (restricted args)",
    );
    expect(before).not.toContain("other.exe");
    main.allowlist.unshift({ pattern: "C:\\Tools\\b.exe", argPattern: "" });
    const added = await build();
    expect(added).toContain("b.exe (any arguments)");
    main.allowlist.reverse();
    expect(await build()).toBe(added);
    file.agents = {};
    await expectContext(params, context("## Approved executables\nnone"));
  }));
it("bounds executable hints and omits unsafe, command and non-path entries", () =>
  withMockedPlatform("win32", async () => {
    approvals({
      main: {
        allowlist: [
          ...[
            "*",
            "node",
            "=command:C:\\Tools\\node.exe --version",
            "C:\\bad\nname.exe",
            "C:\\" + "x".repeat(300) + ".exe",
          ].map((pattern) => ({ pattern })),
          ...Array.from({ length: 12 }, (_, i) => ({
            pattern: "C:\\Tools\\app" + String(i).padStart(2, "0") + ".exe",
          })).toReversed(),
        ],
      },
    });
    const text = await build();
    expect(text?.match(/\(any arguments\)/g)).toHaveLength(10);
    expect(text).toContain("app00.exe");
    expect(text).toContain("app09.exe");
    expect(text).not.toMatch(/app10|app11|=command:|bad|xxx/);
    expect(text!.length).toBeLessThan(3000);
  }));
it.each(["linux", "win32"] as const)("gates approval reads on %s and exec capability", (platform) =>
  withMockedPlatform(platform, async () => {
    const load = vi
      .spyOn(execApprovals, "loadExecApprovalsReadOnlyAsync")
      .mockRejectedValue(new Error("unavailable"));
    await expectContext({ ...params, capabilityToolNames: new Set(["read"]) });
    await expectContext({
      ...params,
      executionHost: false,
      capabilityToolNames: new Set(["exec", "process"]),
    });
    expect(load).not.toHaveBeenCalled();
    await expectContext(
      params,
      platform === "win32" ? context("## Approved executables\nunavailable") : [temporal],
    );
    if (platform === "linux") {
      expect(load).not.toHaveBeenCalled();
    }
  }),
);
function task(
  tool: "image" | "music" | "video",
  overrides: Partial<MediaGenerationOperation> = {},
): MediaGenerationOperation {
  return {
    taskId: tool + "-1",
    taskKind: `${tool}_generation`,
    sourceId: tool === "image" ? "image_generate:provider" : tool + "_generate",
    requesterSessionKey: mediaParams.sessionKey,
    requesterAgentId: "main",
    task: "Generate media",
    status: "running",
    ...overrides,
  };
}
it("refreshes the scoped media snapshot and can explicitly clear it", async () => {
  const read = vi
    .spyOn(mediaActivity, "listMediaGenerationOperations")
    .mockReturnValue([
      task("video", { status: "queued" }),
      task("image", { requesterAgentId: "other" }),
      task("image", { progressSummary: "Rendering" }),
      task("music"),
    ]);
  await expectContext(
    mediaParams,
    media(
      '- tool=image_generate; task=image-1; status=running; provider_json="provider"; progress_json="Rendering"',
      "- tool=music_generate; task=music-1; status=running",
      "- tool=video_generate; task=video-1; status=queued",
    ),
  );
  read.mockReturnValue([]);
  await expectContext(
    mediaParams,
    media(
      "- tool=image_generate; none",
      "- tool=music_generate; none",
      "- tool=video_generate; none",
    ),
  );
});
it("includes only enabled media sections", async () => {
  vi.spyOn(mediaActivity, "listMediaGenerationOperations").mockReturnValue([
    task("image"),
    task("music"),
  ]);
  const input = {
    ...mediaParams,
    capabilityToolNames: new Set(["music_generate", "video_generate"]),
  };
  const line = "- tool=music_generate; task=music-1; status=running";
  await expectContext(input, media(line, "- tool=video_generate; none"));
});
it.each([undefined, "   "])("does not read media without a session: %j", async (sessionKey) => {
  const read = vi.spyOn(mediaActivity, "listMediaGenerationOperations");
  const input = { ...mediaParams, sessionKey };
  await expectContext(
    input,
    media(
      "- tool=image_generate; none",
      "- tool=music_generate; none",
      "- tool=video_generate; none",
    ),
  );
  expect(read).not.toHaveBeenCalled();
});
it("omits snapshots the request already carries unchanged, in either stored carrier form", async () => {
  vi.spyOn(mediaActivity, "listMediaGenerationOperations").mockReturnValue([task("image")]);
  const input = { ...mediaParams, capabilityToolNames: new Set(["image_generate"]) };
  const first = await buildRuntimeFactsContext(input);
  const carriers = [
    buildRuntimeContextCustomMessage("ignored", first),
    buildSystemUpdateMessage(projectRuntimeContextFragments(first), "runtime-context", false),
  ];
  for (const carrier of carriers) {
    expect(omitCarriedSnapshots([carrier])(first)).toEqual([]);
  }
  const expiring = buildSystemUpdateMessage(
    projectRuntimeContextFragments(first),
    "runtime-context",
    true,
  );
  expect(omitCarriedSnapshots([expiring])(first)).toEqual(omitCarriedSnapshots([])(first));
  vi.spyOn(mediaActivity, "listMediaGenerationOperations").mockReturnValue([]);
  expect(omitCarriedSnapshots([carriers[0]])(await buildRuntimeFactsContext(input))).toEqual([
    fact("## Media Generation Tasks\n- tool=image_generate; none"),
  ]);
});

it("adds the pending-update background hint only when an unheld campaign and durable exec apply", async () => {
  const now = Date.parse("2026-12-17T22:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const schedule = vi.spyOn(updateStatusState, "getUpdateSchedule");
  const canStart = vi.spyOn(durableExec, "canStartDurableExecProcess").mockResolvedValue(true);
  const egress = vi.spyOn(egressProxy, "isSecretEgressProxyActive").mockReturnValue(false);
  const withCampaign = (overrides: Record<string, unknown> = {}) =>
    schedule.mockReturnValue({
      campaign: {
        id: "c1",
        state: "waiting-for-idle",
        announcedAtMs: now,
        forceAtMs: now + 900_000,
        updatedAtMs: now,
        ...overrides,
      },
    } as ReturnType<typeof updateStatusState.getUpdateSchedule>);
  const input = {
    ...params,
    sessionKey: "agent:main:main",
    capabilityToolNames: new Set(["exec", "process"]),
  };
  const needle = "A Gateway update restart is pending.";
  const hasHint = async (override: Partial<Parameters<typeof pendingUpdateExecHint>[0]> = {}) =>
    (await pendingUpdateExecHint({ ...input, ...override }))?.includes(needle) === true;

  schedule.mockReturnValue(null);
  expect(await hasHint()).toBe(false);
  withCampaign({ holdUntilMs: now + 60_000 });
  expect(await hasHint()).toBe(false);

  withCampaign({ state: "countdown", applyAtMs: now + 60_000 });
  expect(await hasHint({ capabilityToolNames: new Set(["exec"]) })).toBe(false);
  expect(await hasHint({ sessionKey: undefined })).toBe(false);
  expect(await hasHint({ cfg: { tools: { exec: { host: "node" } } } })).toBe(false);
  expect(await hasHint({ cfg: { tools: { exec: { host: "sandbox" } } } })).toBe(false);
  expect(await hasHint({ sandboxAvailable: true })).toBe(false);
  expect(
    await hasHint({
      cfg: { tools: { exec: { host: "gateway" } } },
      execOverrides: { host: "node" },
    }),
  ).toBe(false);
  expect(
    await hasHint({
      cfg: { agents: { entries: { main: { tools: { exec: { host: "node" } } } } } },
    }),
  ).toBe(false);
  egress.mockReturnValueOnce(true);
  expect(await hasHint()).toBe(false);
  expect(canStart).not.toHaveBeenCalled();

  expect(await hasHint()).toBe(true);
  const elevated = { enabled: true, allowed: true, defaultLevel: "on" as const };
  const nonMain = { agents: { defaults: { sandbox: { mode: "non-main" as const } } } };
  const dmKey = "agent:main:telegram:default:direct:42";
  const hint = (tools: string[], extra = {}) =>
    pendingUpdateExecHint({ ...input, ...extra, capabilityToolNames: new Set(tools) });
  expect(await hint(["gateway_exec", "gateway_process"])).toContain("non-PTY `gateway_exec` work");
  expect(await hint(["gateway_exec"])).toBeUndefined();
  expect(
    await hint(["sandbox_exec", "sandbox_process"], { sandboxAvailable: true }),
  ).toBeUndefined();
  expect(
    await hint(["sandbox_exec", "sandbox_process"], {
      sandboxAvailable: true,
      bashElevated: elevated,
    }),
  ).toContain("non-PTY `sandbox_exec` work");
  expect(
    await hint(["exec", "process"], { cfg: nonMain, sandboxSessionKey: dmKey }),
  ).toBeUndefined();
  const ctx = { agentId: "main", sessionKey: "agent:main:main", config: {} };
  const auth = { activeToolNames: () => ["exec", "process"], assertActive: () => {} };
  const buildPrompt = (
    extra: Partial<Parameters<typeof resolveAgentHarnessBeforePromptBuildResult>[0]>,
  ) =>
    resolveAgentHarnessBeforePromptBuildResult({
      prompt: "hello",
      developerInstructions: "cached",
      messages: [],
      ctx,
      ...extra,
    });
  const built = await buildPrompt({ execHint: {}, toolAuthority: auth });
  expect(built.developerInstructions).toBe("cached");
  expect(built.prompt).toMatch(/^hello[\s\S]*OpenClaw runtime context:[\s\S]*non-PTY `exec` work/);
  expect(built.promptInputRange).toEqual({ start: 0, end: 5 });
  const promptOf = async (extra: Parameters<typeof buildPrompt>[0]) =>
    (await buildPrompt(extra)).prompt;
  expect(await promptOf({ toolAuthority: auth })).toBe("hello");
  expect(
    await promptOf({ ctx: { ...ctx, sandboxed: true }, execHint: {}, toolAuthority: auth }),
  ).toBe("hello");
  expect(
    await promptOf({
      ctx: { ...ctx, sandboxed: true },
      execHint: { bashElevated: elevated },
      toolAuthority: auth,
    }),
  ).toContain(needle);
  expect(
    await promptOf({ execHint: { execOverrides: { host: "node" } }, toolAuthority: auth }),
  ).toBe("hello");
  expect(
    await promptOf({
      ctx: { ...ctx, config: nonMain },
      execHint: { sandboxSessionKey: dmKey },
      toolAuthority: auth,
    }),
  ).toBe("hello");
  expect(
    await promptOf({
      execHint: {},
      execTools: () => {
        throw new Error("boom");
      },
    }),
  ).toBe("hello");
  canStart.mockRejectedValueOnce(new Error("boom"));
  expect(await promptOf({ execHint: {}, toolAuthority: auth })).toBe("hello");
  expect(
    await hasHint({
      sandboxAvailable: true,
      bashElevated: { enabled: true, allowed: true, defaultLevel: "on" },
    }),
  ).toBe(true);
  expect(
    await hasHint({
      cfg: { tools: { exec: { host: "node" } } },
      execOverrides: { host: "gateway" },
    }),
  ).toBe(true);
  expect(
    (await buildRuntimeFactsContext(input)).some(
      (f) => f.kind === "runtime-instruction" && f.text.includes(needle),
    ),
  ).toBe(true);
  expect(
    (await buildRuntimeFactsContext({ ...input, executionHost: false })).some((f) =>
      f.text.includes(needle),
    ),
  ).toBe(false);

  canStart.mockResolvedValueOnce(false);
  expect(await hasHint()).toBe(false);
  schedule.mockReturnValue(null);
  expect(await hasHint()).toBe(false);
});
