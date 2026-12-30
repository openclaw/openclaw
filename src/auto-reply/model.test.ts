import { describe, expect, it } from "vitest";
import { shouldForwardModelCommandToServer } from "./commands-registry.shared.js";
import { extractModelDirective } from "./model.js";
import {
  isModelIndependentDirectiveCommand,
  parseInlineSessionDirectives,
} from "./reply/directive-handling.parse.js";

it.each([
  ["mock-openai/数学🚀", false, true],
  ["mock-openai/数学🚀 summarize", true, false],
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

  it.each([
    ["openai/gpt-5.4", ",review@example.org"],
    ["openai/gpt-5.4", ",@review please check this"],
    ["数学", "，@小周 复核"],
    ["mock/数学!!", "、@review,cc@example.org"],
    ["math", ";@review --runtime default"],
    ["math", ",@review@example.org today"],
    ["local/fast@variant/vision", "！@review"],
    ["local/fast@20260101", "…@name"],
    ["local/fast@q4_K_M", "?@name"],
    ["数学", "，请联系team+qa@example.org"],
    ["数学!", "…给小白:a@b.co"],
    ["mock/数学!!", "、review@example.org -s --runtime"],
    ["math", ";a@example.org,b@example.org"],
    ["math", "；https://example.org/@user"],
    ["math", "!review@example.org/path"],
    ["math", "？请发给a@b.example"],
    ["openrouter/@preset/vision", "。联系我@example.org"],
    ["local/fast@variant/vision", "…see@example.org"],
    ["local/fast@20260101", ",dev@example.org"],
    ["local/fast@q4_K_M", "！a@b.example"],
    ['"math"', "?review@example.org"],
  ])("keeps the entire task after %s in %s", (ref, task) => {
    const aliases = ["数学", "数学!", "数学!!", "fast", "math"];
    const parsed = extractModelDirective("/model " + ref + task, { aliases });
    expect(parsed).toMatchObject({
      rawModel: ref.replaceAll('"', ""),
      rawProfile: undefined,
      scope: undefined,
      rawRuntime: undefined,
      cleaned: task,
    });
  });

  it.each([
    ["math", "lab:work!"],
    ["math", "20260101!"],
    ["math", "q4_K_M!"],
    ["math", "lab:team,review@example.org"],
    ["math!", "user@example.org"],
    ["math,review", "lab:work"],
    ["openai/gpt-5.4,preview", '"openai:work"'],
    ["openai/gpt-5.4,preview", "openai:work"],
    ["math,preview", '"team / ops"'],
    ["数学，预览", '"团队 /status"'],
    ["math,review", '"team / ops"'],
    ["lab/math,review", "lab:work"],
  ])("keeps an account on the full reference %s@%s", (model, account) => {
    const parsed = extractModelDirective(
      "/model " + model + "@" + account + " -s contact a@b.example",
      {
        aliases: ["math", "math,review"],
      },
    );
    expect(parsed).toMatchObject({
      rawModel: model,
      rawProfile: account.replaceAll('"', ""),
      scope: "session",
      cleaned: "contact a@b.example",
    });
  });

  it("rejects a malformed quoted model only in command position", () => {
    const command = String.raw`/model "google/\N" summarize this`;
    expect(extractModelDirective(command)).toMatchObject({
      hasDirective: true,
      invalidQuotedModel: true,
      cleaned: command,
    });
    const task = "Explain " + command;
    expect(extractModelDirective(task)).toMatchObject({ hasDirective: false, cleaned: task });
  });

  it.each(['@"unfinished', '@""', '@"work"x', '@"bad\\q"'])(
    "rejects a broken quoted account on a longer model without dispatching its suffix: %s",
    (suffix) => {
      const body = "/model lab/math,preview" + suffix + " -s";
      const parsed = extractModelDirective(body, { aliases: ["math"] });
      expect(parsed.cleaned).toBe(body);
      expect(parsed.invalidQuotedProfile || parsed.rawProfile === "").toBe(true);
    },
  );

  it.each(["数学!", "math?!", "İ!", "ریاضی‌دان！", "数学!@q4_K_M", "数学!@20260101"])(
    "binds the entire model before the account and scope for %s",
    (model) => {
      for (const aliases of [[], ["数学", "math", "İ", "ریاضی‌دان"]]) {
        for (const prefix of ["", "mock-openai/"]) {
          const rawModel = prefix + model;
          for (const account of ['"mock-openai:work"', "mock-openai:work"]) {
            const command = "/model " + rawModel + "@" + account;
            expect(extractModelDirective(command + " -s", { aliases })).toMatchObject({
              rawModel,
              rawProfile: "mock-openai:work",
              scope: "session",
              cleaned: "",
            });
            expect(
              extractModelDirective(command + " --runtime default -s Explain", { aliases }),
            ).toMatchObject({
              rawModel,
              rawProfile: "mock-openai:work",
              rawRuntime: "default",
              scope: "session",
              cleaned: "Explain",
            });
          }
        }
      }
    },
  );

  it.each(['@"unfinished', '@""', '@"work"x', "@"])(
    "never starts a shorter alias on a malformed account %s",
    (suffix) => {
      const body = "/model lab/数学!" + suffix + " -s";
      const parsed = extractModelDirective(body, { aliases: ["数学"] });
      expect(parsed.cleaned).toBe(body);
      expect(parsed.invalidQuotedProfile || parsed.rawProfile === "").toBe(true);
    },
  );

  it.each(["--runtime", "--runtime=", "runtime=", "harness="])(
    "qualifies an example before considering its incomplete option %s",
    (option) => {
      const options = { isKnownInlineModel: (name: string) => name === "known" };
      const prefix = "/model mock-openai/qa-math@mock-openai:work -s ";
      const task = "Explain /model zz-no-such-model-99 " + option;
      expect(extractModelDirective(prefix + task, options)).toMatchObject({
        rawModel: "mock-openai/qa-math",
        rawProfile: "mock-openai:work",
        scope: "session",
        cleaned: task,
      });
      for (const second of [
        "known ",
        "default ",
        "42 ",
        "lab/id ",
        "@work ",
        "unknown -s ",
        ":unknown ",
        "",
      ]) {
        const body = prefix + "Explain /model " + second + option;
        expect(extractModelDirective(body, options)).toMatchObject({
          cleaned: body,
          rawProfile: "",
        });
      }
    },
  );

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

  it.each(['"/model @google:work"', '"a /model @google:work name"'])(
    "does not count account text inside %s as another selection",
    (arg) => {
      const task = `Summarize /model ${arg}`;
      const line = `/model openai/gpt-5.4 -s ${task}`;
      expect(extractModelDirective(line)).toMatchObject({
        rawModel: "openai/gpt-5.4",
        cleaned: task,
        scope: "session",
      });
      expect(extractModelDirective(line + " /model @google:real")).toMatchObject({
        rawProfile: "",
        cleaned: line + " /model @google:real",
      });
    },
  );

  it.each([
    'sample@"a /model @google:work name"',
    '"a /model @google:work"@"b /model @google:key"',
  ])("rejects a second real account selection even when the ID contains commands: %s", (arg) => {
    const line = `/model openai/gpt-5.4 -s Summarize /model ${arg}`;
    expect(extractModelDirective(line)).toMatchObject({ rawProfile: "", cleaned: line });
  });

  it.each([
    'Explain ` /model "sample /word `',
    'Explain ` /model "sample /verbose off `',
    'Explain\n```text\n/model "sample /word\n```\nthen',
  ])("keeps model command projection aligned across %s", (task) => {
    const message = `/think high/model openai/gpt-5.4 -s ${task} /verbose on`;
    let projected = message;
    const result = parseInlineSessionDirectives(message, {
      onRemove: (from, to) => {
        projected = projected.slice(0, from) + projected.slice(to);
      },
    });
    expect(result).toMatchObject({
      thinkLevel: "high",
      rawModelDirective: "openai/gpt-5.4",
      modelScope: "session",
      verboseLevel: "on",
      cleaned: task,
    });
    expect(projected).toBe(task);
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
    ["fable --ſession", "fable", undefined, "--ſession"],
    ["ریاضی\u200cدان", "ریاضی\u200cدان", undefined, ""],
    ["lab/क्\u200dष --runtime codex", "lab/क्\u200dष", "codex", ""],
    ["数学 -ſ", "数学", undefined, "-ſ"],
    ["模型 --runtime K", "模型", undefined, "--runtime K"],
    ["-s opus", undefined, undefined, "opus"],
    ['"openrouter/free"', "openrouter/free", undefined, ""],
    ["lab/模型２ --runtime codex", "lab/模型２", "codex", ""],
    ["cafe\u0301，继续", "cafe\u0301", undefined, "，继续"],
    ["mock-openai/数学🚀，继续", "mock-openai/数学🚀", undefined, "，继续"],
    ["数学 --runtime-extra", "数学", undefined, "--runtime-extra"],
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
    ["mock-openai/数学🚀", "mock-openai/数学🚀", undefined],
    ["mock-openai/数学🚀@work", "mock-openai/数学🚀", "work"],
    ['mock-openai/数学🚀@"my work"', "mock-openai/数学🚀", "my work"],
    ["provider/math!", "provider/math!", undefined],
    ["ریاضی\u200cدان", "ریاضی\u200cدان", undefined],
  ])("matches the full configured alias or provider path: %s", (arg, rawModel, rawProfile) => {
    const aliases = ["数学", "数学🚀", "math", "math!", "ریاضی", "ریاضی\u200cدان"];
    expect(extractModelDirective(`/model ${arg} -s`, { aliases })).toMatchObject({
      rawModel,
      rawProfile,
      scope: "session",
      cleaned: "",
    });
  });

  it.each([
    ["数学!，继续", "数学!", "，继续"],
    ["mock-openai/数学!，继续", "mock-openai/数学!", "，继续"],
    ["数学!!, next", "数学!!", ", next"],
    ["数学!🚀，继续", "数学!🚀", "，继续"],
    ["数学🚀，继续", "数学🚀", "，继续"],
    ["数学! --runtime default, next", "数学!", ", next"],
  ])(
    "keeps the longest configured alias before task punctuation: %s",
    (args, rawModel, cleaned) => {
      const aliases = ["数学", "数学!", "数学!!", "数学!🚀"];
      for (const order of [aliases, aliases.toReversed()]) {
        expect(extractModelDirective(`/model ${args}`, { aliases: order })).toMatchObject({
          rawModel,
          cleaned,
        });
      }
    },
  );

  it.each(["local/fast@variant/vision", "openrouter/@preset/vision"])(
    "keeps task punctuation after the final path segment of %s",
    (rawModel) => {
      for (const task of ["，继续", ",next", "！"]) {
        expect(
          extractModelDirective("/model " + rawModel + task, { aliases: ["fast"] }),
        ).toMatchObject({
          rawModel,
          rawProfile: undefined,
          cleaned: task,
        });
      }
    },
  );

  it.each(["fast", "swiftalias"])("preserves a path after an interior @ for %s", (name) => {
    const rawModel = "local/" + name + "@variant/vision";
    const aliases = [name, name + "!"];
    expect(extractModelDirective("/model " + rawModel + " -s", { aliases })).toMatchObject({
      rawModel,
      rawProfile: undefined,
      scope: "session",
      cleaned: "",
    });
    expect(
      extractModelDirective("/model " + rawModel + '@"team / ops" -s', { aliases }),
    ).toMatchObject({
      rawModel,
      rawProfile: "team / ops",
      scope: "session",
      cleaned: "",
    });
  });

  it.each(["", "local/"])("matches lowercase expansion at input boundaries for %s", (provider) => {
    const rawModel = provider + "i\u0307!";
    for (const aliases of [
      ["İ", "İ!"],
      ["İ!", "İ"],
    ]) {
      expect(extractModelDirective("/model " + rawModel + "，continue", { aliases })).toMatchObject(
        {
          rawModel,
          cleaned: "，continue",
        },
      );
    }
  });

  it.each(["--runtime", "--runtime=", "runtime=", "harness="])(
    "keeps a colon as the option boundary for %s",
    (option) => {
      for (const prefix of ["/think high ", "/verbose on ", ""]) {
        expect(parseInlineSessionDirectives(prefix + "/model:" + option)).toMatchObject({
          unexpectedModelOption: option,
        });
      }
      const task = "Explain /model:" + option;
      expect(parseInlineSessionDirectives("/think high " + task)).toMatchObject({
        cleaned: task,
        hasModelDirective: false,
      });
    },
  );

  it("uses the selected provider's longest available alias before task punctuation", () => {
    const short = { alias: "math", ref: { provider: "openai", model: "short" } };
    const long = { alias: "math!", ref: { provider: "other", model: "long" } };
    const modelAliasIndex = {
      byAlias: new Map([
        ["math", short],
        ["math!", long],
      ]),
      byProviderAlias: new Map([
        ["openai/math", short],
        ["other/math!", long],
      ]),
      byKey: new Map(),
    };
    for (const modelAliases of [
      ["math", "math!"],
      ["math!", "math"],
    ]) {
      for (const [input, rawModelDirective, cleaned] of [
        ["openai/math!，continue", "openai/math", "!，continue"],
        ["OPENAI/MATH!, next", "OPENAI/MATH", "!, next"],
        ["other/math!，continue", "other/math!", "，continue"],
        ["math!，continue", "math!", "，continue"],
      ]) {
        expect(
          parseInlineSessionDirectives("/model " + input, { modelAliases, modelAliasIndex }),
        ).toMatchObject({ rawModelDirective, cleaned });
      }
    }
  });

  it.each(['openai/gpt-5.4@"openai:work"', "openai/gpt-5.4@openai:work", '@"openai:work"'])(
    "recognizes task punctuation only after the runtime value for %s",
    (ref) => {
      for (const option of ["--runtime default", "-s runtime=default", "harness=default"]) {
        for (const task of [", summarize this", "，继续"]) {
          expect(extractModelDirective("/model " + ref + " " + option + task)).toMatchObject({
            rawProfile: "openai:work",
            rawRuntime: "default",
            cleaned: task,
          });
        }
      }
      expect(extractModelDirective("/model " + ref + ", next").rawProfile).not.toBe("openai:work");
    },
  );

  it.each(["--runtime default", "runtime=default", "harness=default"])(
    "keeps the task separator after %s without accepting part of an invalid ID",
    (option) => {
      const prefix = `/model openai/gpt-5.5 ${option}`;
      for (const task of [", summarize this", "，继续"]) {
        expect(extractModelDirective(prefix + task)).toMatchObject({
          rawRuntime: "default",
          cleaned: task,
        });
      }
      for (const bad of ["/sub", "@work", "K", "=extra"]) {
        const parsed = extractModelDirective(prefix + bad);
        expect(parsed.rawRuntime).toBeUndefined();
        expect(parsed.unexpectedOption).toBeTruthy();
      }
    },
  );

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
