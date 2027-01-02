import { describe, expect, it } from "vitest";
import { buildModelAliasIndex } from "../agents/model-selection.js";
import { shouldForwardModelCommandToServer } from "./commands-registry.shared.js";
import { extractModelDirective } from "./model.js";
import {
  isModelIndependentDirectiveCommand,
  parseInlineSessionDirectives,
} from "./reply/directive-handling.parse.js";

it.each([
  ["@google:work", true, true],
  ['@"google:account+work"', true, true],
  ["@google:work summarize this", true, false],
  ["google/gemini-4-neon", false, true],
  ["google/gemini-4-argon@google:work", true, true],
  ["google/gemini-4-neon@google:work+team", true, true],
  ["google/gemini-4-neon@google:ops!", true, true],
  ['google/gemini-4-neon@"google:team/work"', true, true],
  ["google/gemini-4-neon@", true, true],
  ["sample/model@20260101", false, true],
  ["sample/model@q4_K_M", false, true],
  ["sample/model@20260101@sample:work", true, true],
  ["google/gemini-4-neon -s", true, true],
  ["google/gemini-4-neon explain this", true, false],
] as const)("routes /model %s without consuming inline tasks", (args, forward, independent) => {
  expect(shouldForwardModelCommandToServer(args)).toBe(forward);
  expect(isModelIndependentDirectiveCommand("model", args)).toBe(independent);
});

describe("extractModelDirective", () => {
  it("preserves sibling directive text inside the selected account ID", () => {
    expect(
      parseInlineSessionDirectives('/model @"google:team /think high ops" /verbose on'),
    ).toMatchObject({
      rawModelProfile: "google:team /think high ops",
      hasThinkDirective: false,
      hasVerboseDirective: true,
      cleaned: "",
    });
  });

  it.each(["    ", "\t"])("keeps same-line spacing out of Markdown indentation: %j", (gap) => {
    const first = "/model @google:work";
    const second = "/model @google:key";
    const body = `${first}${gap}${second} summarize this`;
    expect(extractModelDirective(body)).toMatchObject({ rawProfile: "", cleaned: body });
    expect(extractModelDirective(`${first}\n\n    ${second}\n\nExplain`)).toMatchObject({
      rawProfile: "google:work",
      cleaned: `\n    ${second}\n\nExplain`,
    });
  });

  it("distinguishes a model mention in a task from a competing selection", () => {
    const options = { isKnownInlineModel: (name: string) => name === "known" };
    const command = "/model @google:work Explain what /model options are available";
    expect(extractModelDirective(command, options)).toMatchObject({
      rawProfile: "google:work",
      cleaned: "Explain what /model options are available",
    });
    expect(extractModelDirective(`${command} /model known`, options).rawProfile).toBe("");
    expect(extractModelDirective(`${command} /model @google:key`, options).rawProfile).toBe("");
    const task = "Explain what /model --runtime-config means";
    expect(extractModelDirective(`/model @google:work ${task}`, options)).toMatchObject({
      rawProfile: "google:work",
      cleaned: task,
    });
  });

  it("keeps indented examples after removing a sibling directive", () => {
    const example = "    /model @google:work\n\nExplain the example.";
    const parsed = parseInlineSessionDirectives(`/think high\n\n${example}`);
    expect(parsed.hasThinkDirective).toBe(true);
    expect(parsed.hasModelDirective).toBe(false);
    expect(parsed.cleaned).toContain(example);
  });

  it.each([
    ['"sample/model name@20260101"', "sample/model name@20260101"],
    ["sample/model@20260101", "sample/model@20260101"],
  ])("keeps the date in %s when the task mentions /model", (ref, rawModel) => {
    expect(extractModelDirective(`/model ${ref} Explain /model options`)).toMatchObject({
      rawModel,
      rawProfile: undefined,
      cleaned: "Explain /model options",
    });
    const conflict = `/model ${ref} /model @sample:work summarize this`;
    expect(extractModelDirective(conflict)).toMatchObject({ rawProfile: "", cleaned: conflict });
    const later = `/model ${ref} /model sample/other /model @sample:work summarize this`;
    expect(extractModelDirective(later)).toMatchObject({ rawProfile: "", cleaned: later });
  });

  it("allows whitespace before an explicit account selection", () => {
    expect(extractModelDirective(" \n\t/model @google:work")).toMatchObject({
      hasDirective: true,
      rawProfile: "google:work",
    });
  });

  it.each([
    "Explain ` /model @google:work `",
    "Explain this example\n```text\n/model @google:work\n```",
    "Explain ` /current `",
    "Explain ` /model --runtime codex `",
  ])("skips code before the first model selection in %s", (example) => {
    const options = { aliases: ["current"] };
    expect(extractModelDirective(example, options)).toMatchObject({
      hasDirective: false,
      cleaned: example,
    });
    expect(extractModelDirective(`${example}\n/model @google:key`, options)).toMatchObject({
      hasDirective: true,
      rawProfile: "google:key",
      cleaned: `${example}\n`,
    });
  });

  it.each([
    ["-s opus", undefined, undefined, "opus"],
    ['"openrouter/free"', "openrouter/free", undefined, ""],
    ["--runtime codex", undefined, "codex", ""],
    ["runtime=codex", undefined, "codex", ""],
    ["harness=codex", undefined, "codex", ""],
    ["--runtime --session", undefined, undefined, "--runtime --session"],
    [
      "openai/gpt-5.6-luna runtime-extra=codex",
      "openai/gpt-5.6-luna",
      undefined,
      "runtime-extra=codex",
    ],
  ] as const)("parses model options: %s", (args, rawModel, rawRuntime, cleaned) => {
    const parsed = extractModelDirective(`/model ${args}`);
    expect(parsed).toMatchObject({ hasDirective: true, rawModel, rawRuntime, cleaned });
  });

  it.each([
    "vllm/qwen -g",
    "vllm/qwen --agent",
    "vllm/qwen --runtime codex",
    "vllm/qwen@work",
    'vllm/qwen "quoted"\\name\n-g',
  ])("preserves JSON-quoted model data: %j", (rawModel) => {
    expect(
      extractModelDirective(`/model ${JSON.stringify(rawModel)} --runtime auto`),
    ).toMatchObject({
      hasDirective: true,
      rawModel,
      rawProfile: undefined,
      rawRuntime: "auto",
      scope: undefined,
      scopeConflict: false,
      cleaned: "",
    });
  });

  it.each([
    ["数学", "数学", undefined, ""],
    ["sample/数学 -s", "sample/数学", undefined, ""],
    ["i\u0307", "i\u0307", undefined, ""],
    ["数学🚀 请总结", "数学🚀", undefined, "请总结"],
    ["数学@sample:work", "数学", "sample:work", ""],
    ['gpt数学@"my work" --runtime codex', "gpt数学", "my work", ""],
    ["gpt请总结", "gpt", undefined, "请总结"],
    ["other/gpt数学", "other/gpt", undefined, "数学"],
    ["gpt旧名", "gpt", undefined, "旧名"],
    ["other/gpt\u212a", "other/gpt", undefined, "\u212a"],
  ])(
    "selects the active agent's alias in any script: %s",
    (args, rawModel, rawProfile, cleaned) => {
      const aliasIndex = buildModelAliasIndex({
        cfg: {
          agents: {
            defaults: {
              models: {
                "other/gpt": { alias: "gpt" },
                "sample/math": { alias: "数学" },
                "sample/rocket": { alias: "数学🚀" },
                "sample/mixed": { alias: "gpt数学" },
                "sample/dotted": { alias: "İ" },
                "sample/renamed": { alias: "gpt旧名" },
              },
            },
            entries: { main: { models: { "sample/renamed": { alias: "本地" } } } },
          },
        },
        agentId: "main",
        defaultProvider: "sample",
      });
      expect(extractModelDirective(`/model ${args}`, { aliasIndex })).toMatchObject({
        hasDirective: true,
        rawModel,
        rawProfile,
        cleaned,
      });
      const task = "请解释 /model 提供商/模型 怎么用";
      expect(extractModelDirective(`/model @sample:work ${task}`, { aliasIndex })).toMatchObject({
        rawProfile: "sample:work",
        cleaned: task,
      });
    },
  );

  it("allows profile overrides after OpenRouter preset paths", () => {
    expect(extractModelDirective("/model openrouter/@preset/kimi-2-5@work")).toMatchObject({
      hasDirective: true,
      rawModel: "openrouter/@preset/kimi-2-5",
      rawProfile: "work",
    });
  });

  it.each(["--runtime codex -s", "-s --runtime codex"])("parses alias options: %s", (options) => {
    const parsed = extractModelDirective(`/gpt ${options}`, { aliases: ["gpt"] });
    expect(parsed).toMatchObject({ rawModel: "gpt", rawRuntime: "codex", cleaned: "" });
  });

  it.each([
    ["/gpt: --session", ["gpt", "sonnet", "opus"], "gpt", "alias", ""],
    ["switch to /OPUS please", ["opus"], "OPUS", "alias", "switch to please"],
    ["/model status /gpt", ["gpt"], "status", "model", "/gpt"],
  ] as const)(
    "recognizes aliases and literal model precedence: %s",
    (body, aliases, rawModel, source, cleaned) => {
      expect(extractModelDirective(body, { aliases: [...aliases] })).toMatchObject({
        hasDirective: true,
        rawModel,
        source,
        cleaned,
        rawRuntime: undefined,
      });
    },
  );

  it("preserves duplicate alias options for validation", () => {
    expect(
      extractModelDirective("/gpt --runtime codex --runtime acp", { aliases: ["gpt"] }),
    ).toMatchObject({ rawRuntime: "codex", cleaned: "--runtime acp" });
    expect(extractModelDirective("/gpt -s --session", { aliases: ["gpt"] })).toMatchObject({
      scopeConflict: true,
      cleaned: "--session",
    });
  });

  it.each(["/gpt-turbo", ""])("rejects partial or absent aliases: %j", (body) => {
    const parsed = extractModelDirective(body, { aliases: ["gpt"] });
    expect(parsed).toMatchObject({ hasDirective: false, cleaned: body });
  });
});
