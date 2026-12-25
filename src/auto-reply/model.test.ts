import { describe, expect, it } from "vitest";
import { extractModelDirective } from "./model.js";

describe("extractModelDirective", () => {
  it.each([
    ["fable --ſession", "fable", undefined, "--ſession"],
    ["ریاضی\u200cدان", "ریاضی\u200cدان", undefined, ""],
    ["lab/क्\u200dष --runtime codex", "lab/क्\u200dष", "codex", ""],
    ["数学 -ſ", "数学", undefined, "-ſ"],
    ["模型 --runtime K", "模型", undefined, "--runtime K"],
    ["-s opus", undefined, undefined, "opus"],
    ['"openrouter/free"', "openrouter/free", undefined, ""],
    ["lab/模型２ --runtime codex", "lab/模型２", "codex", ""],
    ["cafe\u0301，继续", "cafe\u0301", undefined, "，继续"],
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
    "vllm/qwen@",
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
    ["数学🚀", "数学🚀", undefined],
    ["数学🚀@work", "数学🚀", "work"],
    ['数学🚀@"my work"', "数学🚀", "my work"],
    ["数学", "数学", undefined],
    ["数学/模型", "数学/模型", undefined],
    ["ریاضی\u200cدان", "ریاضی\u200cدان", undefined],
  ])("matches the full configured alias or provider path: %s", (arg, rawModel, rawProfile) => {
    const aliases = ["数学", "数学🚀", "ریاضی", "ریاضی\u200cدان"];
    expect(extractModelDirective(`/model ${arg} -s`, { aliases })).toMatchObject({
      rawModel,
      rawProfile,
      scope: "session",
      cleaned: "",
    });
  });

  it("keeps ASCII options case-insensitive after a Unicode name", () => {
    expect(extractModelDirective("/MODEL 数学 --SeSSion --RUNTIME codex")).toMatchObject({
      rawModel: "数学",
      scope: "session",
      rawRuntime: "codex",
      cleaned: "",
    });
  });

  it.each([
    String.raw`"openai/gpt-5.5"@"openai:work\U0041"`,
    String.raw`数学@"openai:work\U0041"`,
    String.raw`"数学"@"bad\q"`,
    '"数学"@"unfinished',
    '数学@""',
  ])("rejects the entire reference with a malformed profile: %s", (ref) => {
    const body = `/model ${ref} --global`;
    expect(extractModelDirective(body)).toMatchObject({
      hasDirective: false,
      cleaned: body,
      invalidQuotedProfile: true,
    });
    const mention = `Explain ${body}`;
    const parsed = extractModelDirective(mention);
    expect(parsed).toMatchObject({ hasDirective: false, cleaned: mention });
    expect(parsed.invalidQuotedProfile).toBeFalsy();
  });

  it.each(['"数学"', "数学"])("decodes valid quoted profiles after %s", (ref) => {
    expect(extractModelDirective(String.raw`/model ${ref}@"openai:work\u0041" -s`)).toMatchObject({
      hasDirective: true,
      rawModel: "数学",
      rawProfile: "openai:workA",
      scope: "session",
      cleaned: "",
    });
  });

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
