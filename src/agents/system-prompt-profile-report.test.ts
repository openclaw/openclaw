import { describe, expect, it } from "vitest";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";
import { BUILT_IN_MODEL_PROFILE_IDS } from "./model-profiles/public-ids.generated.js";
import { buildModelProfileReport, readModelProfileReport } from "./system-prompt-profile-report.js";
import { buildSystemPromptReport } from "./system-prompt-report.js";

const context = {
  providerId: "openai",
  canonicalModelId: "gpt-5.4",
  runtime: "embedded",
  task: "chat",
} as const;
const inputs = {
  generatedAt: 0,
  bootstrapMaxChars: 100,
  systemPrompt: "",
  injectedWorkspaceFiles: [],
  skillsPrompt: "",
  tools: [],
};
const toolPath = "/openclaw.ai/embedded/chat/defaults/tools/";

function readSaved(modelProfile: unknown) {
  const run = buildSystemPromptReport({ ...inputs, source: "run" });
  return readModelProfileReport(Object.assign(run, { modelProfile }));
}

describe("admitted profile diagnostics", () => {
  it("reports the selected presentation and workspace budget without values", () => {
    const profile = resolveBuiltInModelProfile({
      runtime: "embedded",
      task: "chat",
      modelSizeClass: "tiny",
    });
    const report = buildModelProfileReport(profile);
    expect(report).toMatchObject({ profileId: "openclaw/small", selectionSource: "size" });
    expect(
      report.origins
        .filter((origin) => origin.profileId === "openclaw/small")
        .map((origin) => origin.field),
    ).toEqual([
      toolPath + "catalog",
      "/openclaw.ai/embedded/chat/defaults/workspaceContext",
      "/behavior/chat/prompt/sectionReplacements/execution_bias",
    ]);
    expect(readSaved(report)).toEqual(report);
    expect(JSON.stringify(report)).not.toMatch(/AGENTS\.md|11500|Follow the request/);
  });

  it("distinguishes inherited embedded owner origins from common prompt origins", () => {
    const profile = resolveBuiltInModelProfile(context, {
      agent: "openclaw/gpt-5",
      defaults: "openclaw/base",
    });
    const report = buildModelProfileReport(profile);
    expect(report).toMatchObject({
      status: "resolved",
      profileId: "openclaw/gpt-5",
      selectionSource: "agent-explicit",
      ancestry: [{ profileId: "openclaw/base" }, { profileId: "openclaw/gpt-5" }],
      truncated: false,
    });
    expect(report.origins).toEqual(
      expect.arrayContaining([
        {
          field: "/behavior/chat/prompt/instructions",
          profileId: "openclaw/gpt-5",
          kind: "profile",
          inherited: false,
        },
        {
          field: "/openclaw.ai/embedded/chat/defaults/tools/toolSearch/searchDefaultLimit",
          profileId: "openclaw/base",
          kind: "base",
          inherited: true,
        },
      ]),
    );
    for (const tool of ["toolSearch", "codeMode"] as const) {
      const prefix = toolPath + tool + "/";
      const paths = Object.keys(profile[tool].origins).map((key) => prefix + key);
      expect(paths).toHaveLength(tool === "toolSearch" ? 4 : 11);
      expect(report.origins.filter(({ field }) => field.startsWith(prefix))).toEqual(
        paths.map((field) => ({
          field,
          profileId: "openclaw/base",
          kind: "base",
          inherited: true,
        })),
      );
    }
    expect(readSaved(report)).toEqual(report);
    expect(JSON.stringify(report)).not.toMatch(/persona_latch|packIdentity|defaults":|context"/u);
  });

  it("reports only the exact cache retention origin at build and replay", () => {
    const defaults = { cache: { retention: "long" } };
    const profileId = "openclaw/base";
    const profile = prepareOpenClawModelProfiles(
      {
        schemaVersion: 2,
        profiles: [
          {
            apiVersion: "agentprofiles.io/v2",
            kind: "AgentProfile",
            metadata: { namespace: "openclaw", name: "base" },
            spec: { common: { behavior: { chat: { defaults } } } },
          },
        ],
        bindings: [],
      },
      { fallbackProfileId: profileId },
    )(context);
    const field = "/behavior/chat/defaults/cache/retention";
    const nested = field + "/private";
    const { resolved } = profile;
    const origin = { profileId, kind: "base" as const, inherited: false };
    const origins = { ...resolved.origins, [nested]: origin };
    const report = buildModelProfileReport({ ...profile, resolved: { ...resolved, origins } });
    expect(report.origins).toEqual([
      { ...origin, field },
      { ...origin, field: "[redacted]" },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/long|private/u);
    const saved = {
      ...report,
      origins: [
        { ...origin, field },
        { ...origin, field: nested },
      ],
    };
    expect(readSaved(saved)).toEqual(report);
  });

  it("reports the selected Code Mode override without its value or owner metadata", () => {
    const profileId = "openclaw/gpt-5";
    const profile = resolveBuiltInModelProfile(context, { agent: profileId });
    const run = buildSystemPromptReport({
      ...inputs,
      source: "run",
      modelProfile: {
        ...profile,
        codeMode: {
          defaults: { ...profile.codeMode.defaults, timeoutMs: 54321 },
          origins: {
            ...profile.codeMode.origins,
            timeoutMs: { profileId, kind: "profile", inherited: false, packIdentity: "private" },
          },
        },
      },
    });
    const saved = readModelProfileReport(run);
    expect(saved).toEqual(run.modelProfile);
    expect(saved).toMatchObject({
      origins: expect.arrayContaining([
        { field: toolPath + "codeMode/timeoutMs", profileId, kind: "profile", inherited: false },
      ]),
    });
    expect(JSON.stringify(saved)).not.toMatch(/54321|private|packIdentity|persona_latch/u);
    const native = resolveBuiltInModelProfile(
      { ...context, runtime: "native-fixture" },
      { agent: profileId },
    );
    const nativeReport = buildModelProfileReport(native);
    expect(nativeReport.origins.some(({ field }) => field.startsWith(toolPath))).toBe(false);
  });

  it("leaves estimates and runs without an admitted plan unattributed", () => {
    const modelProfile = resolveBuiltInModelProfile(context);
    const estimate = buildSystemPromptReport({ ...inputs, source: "estimate", modelProfile });
    expect(estimate).not.toHaveProperty("modelProfile");
    const run = buildSystemPromptReport({ ...inputs, source: "run" });
    expect(run).not.toHaveProperty("modelProfile");
    expect(
      readModelProfileReport({ ...estimate, modelProfile: buildModelProfileReport(modelProfile) }),
    ).toBeUndefined();
  });

  it("bounds each collection and excludes even identifier-shaped private data", () => {
    const profile = resolveBuiltInModelProfile(context);
    const profileId = "openclaw/private-name";
    const report = buildModelProfileReport({
      ...profile,
      resolved: {
        ...profile.resolved,
        profileId,
        ancestry: Array.from({ length: 40 }, () => ({ profileId, packIdentity: "/private-pack" })),
        origins: Object.fromEntries(
          Array.from({ length: 40 }, (_, index) => [
            `/behavior/chat/prompt/sectionReplacements/private${index}`,
            { profileId, kind: "profile" as const, inherited: true, packIdentity: "/private" },
          ]),
        ),
        diagnostics: Array.from({ length: 40 }, () => ({
          profileId,
          reason: "private/pack:mismatch:canonicalModelId",
        })),
      },
    });
    expect(report.profileId).toBe("[redacted]");
    expect(report.ancestry).toHaveLength(32);
    expect(report.origins).toHaveLength(32);
    expect(report.origins.filter(({ field }) => field.startsWith(toolPath))).toHaveLength(15);
    expect(report.diagnostics).toHaveLength(32);
    expect(report.truncated).toBe(true);
    expect(readSaved(report)).toEqual(report);
    expect(JSON.stringify(report)).not.toMatch(/private|packIdentity|persona_latch/u);
  });

  it("admits generated profile IDs in every saved metadata position", () => {
    for (const profileId of BUILT_IN_MODEL_PROFILE_IDS) {
      const saved = {
        status: "resolved",
        profileId,
        selectionSource: "model",
        ancestry: [{ profileId }],
        origins: [
          { field: toolPath + "codeMode/mode", profileId, kind: "profile", inherited: false },
        ],
        diagnostics: [{ profileId, reason: `${profileId}:mismatch:providerId` }],
        truncated: false,
      };
      expect(readSaved(saved)).toEqual(saved);
    }
  });

  it("filters private labels, values and malformed entries from mixed saved reports", () => {
    const profileId = "openclaw/base";
    const field = toolPath + "codeMode/executor";
    const origin = { field, profileId, kind: "base", inherited: true };
    const redacted = "[redacted]";
    const saved = {
      status: "resolved",
      profileId: "openclaw/base ",
      selectionSource: "private",
      ancestry: [null, { profileId, packIdentity: "private" }],
      origins: [
        null,
        { ...origin, value: "private" },
        { ...origin, field: field + "/private", profileId: "openclaw/base-private" },
        { ...origin, kind: "private" },
        { ...origin, inherited: "true" },
      ],
      diagnostics: [
        { profileId, reason: "missing:wireModelId", message: "private" },
        { profileId, reason: "openclaw/private:mismatch:task" },
        { profileId, reason: "mismatch:task:private" },
        { profileId: [profileId], reason: ["missing:task"] },
        null,
      ],
      truncated: "true",
      prompt: "private",
    };
    expect(readSaved(saved)).toEqual({
      status: "resolved",
      profileId: redacted,
      selectionSource: redacted,
      ancestry: [{ profileId: redacted }, { profileId }],
      origins: [origin, { ...origin, field: redacted, profileId: redacted }],
      diagnostics: [
        { profileId, reason: "missing:wireModelId" },
        { profileId, reason: redacted },
        { profileId, reason: redacted },
        { profileId: redacted, reason: redacted },
        { profileId: redacted, reason: redacted },
      ],
      truncated: false,
    });
    expect(saved.origins).toHaveLength(5);
    expect(readSaved({ ...saved, status: "native-deferred" })).toEqual({
      status: "native-deferred",
    });
    expect(readSaved({ ...saved, status: "private" })).toBeUndefined();
  });

  it.each(["profileId", "selectionSource"] as const)(
    "omits a saved selection without a nonblank %s",
    (key) => {
      const report = buildModelProfileReport(resolveBuiltInModelProfile(context));
      for (const invalid of [undefined, null, "", "  ", 42, ["openclaw/base"]]) {
        expect(readSaved({ ...report, [key]: invalid })).toBeUndefined();
      }
    },
  );

  it.each(["ancestry", "origins", "diagnostics"] as const)(
    "validates and bounds saved %s independently",
    (key) => {
      const report = buildModelProfileReport(resolveBuiltInModelProfile(context));
      expect(readSaved({ ...report, [key]: "private" })).toBeUndefined();
      const entries = Array.from({ length: 33 }, () => ({
        field: toolPath + "codeMode/enabled",
        profileId: "openclaw/base",
        kind: "base",
        inherited: true,
        reason: "mismatch:runtime",
      }));
      const saved = readSaved({ ...report, [key]: entries });
      expect(saved).toMatchObject({ status: "resolved", truncated: true });
      expect(saved?.status === "resolved" && saved[key]).toHaveLength(32);
      expect(entries).toHaveLength(33);
    },
  );
});
