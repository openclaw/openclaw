import fs from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLlamaServerPreset,
  removeManagedLlamaCppDraft,
  type LlamaServerPresetOptions,
} from "./llama-server-preset.js";
import { prepareManagedLlamaServer } from "./managed-server.js";
import { LLAMA_CPP_MODEL_RECIPES } from "./model-catalog.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
});
const EMBEDDING = "[embeddinggemma-300m-qat-q8_0]";
const CAPACITY = "parallel = 1\nctx-size = 2048\nubatch-size = 2048\n";

function refreshEmbedding(
  existing: string | undefined,
  options: Partial<LlamaServerPresetOptions> = {},
): string {
  return buildLlamaServerPreset(existing, {
    chatModel: { mode: "remove" },
    embeddingModelPath: "/models/embedding.gguf",
    ...options,
  });
}

it.each([
  {
    label: "a native override",
    modelPath: "/models/chat.gguf",
    env: { LLAMA_ARG_SPEC_TYPE: "none" },
  },
  { label: "cache relocation", modelPath: "/models-new/chat.gguf", env: {} },
])("removes an already-enabled managed companion after $label", ({ modelPath, env }) => {
  const draft = LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.draft)!.draft!;
  const chatModel = {
    mode: "configure" as const,
    id: "chat",
    path: "/models/chat.gguf",
    contextSize: 65536,
    draft: { recipe: draft },
  };
  const initial = refreshEmbedding(undefined, {
    chatModel: {
      ...chatModel,
      draft: { recipe: draft, path: path.join("/models", draft.artifact.fileName) },
    },
  });
  const preset = buildLlamaServerPreset(initial, {
    chatModel: { ...chatModel, path: modelPath },
    serviceSettings: { env },
  });
  expect(preset).not.toMatch(/spec-(?:type|draft-)|OpenClaw managed draft companion/u);
  expect(preset).toContain(`model = ${modelPath}`);
  expect(preset).toContain("ctx-size = 65536");
  expect(preset.slice(preset.indexOf(EMBEDDING))).toBe(initial.slice(initial.indexOf(EMBEDDING)));
});

it("removes or keeps only the managed companion lines it wrote after the model key becomes m", () => {
  const draft = LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.draft)!.draft!;
  const chatModel = {
    mode: "configure" as const,
    id: "chat",
    path: "/models/chat.gguf",
    contextSize: 65536,
  };
  const edited = refreshEmbedding(undefined, {
    chatModel: {
      ...chatModel,
      draft: { recipe: draft, path: path.join("/models", draft.artifact.fileName) },
    },
  }).replace("model = /models/chat.gguf", "m = /models/chat.gguf");

  expect(removeManagedLlamaCppDraft(edited, "chat")).not.toMatch(
    /spec-|n-gpu-layers|OpenClaw managed draft companion/u,
  );
  const userLine = edited.replace(
    "n-gpu-layers = all\n",
    "n-gpu-layers = all\nn-gpu-layers = all\n",
  );
  expect(removeManagedLlamaCppDraft(userLine, "chat")).toMatch(/^n-gpu-layers = all$/mu);
  const editedThenAppended = edited
    .replace("n-gpu-layers = all\n", "n-gpu-layers = 40\n")
    .replace(`\n${EMBEDDING}`, `n-gpu-layers = all\n\n${EMBEDDING}`);
  expect(removeManagedLlamaCppDraft(editedThenAppended, "chat")).toMatch(
    /^n-gpu-layers = 40\nn-gpu-layers = all$/mu,
  );
  const earlierEdit = removeManagedLlamaCppDraft(
    edited.replace(/^spec-draft-n-max = .*$/mu, "spec-draft-n-max = 3"),
    "chat",
  );
  expect(earlierEdit).toMatch(/^spec-draft-n-max = 3$/mu);
  expect(earlierEdit).not.toMatch(
    /spec-type|spec-draft-model|spec-draft-ngl|n-gpu-layers|OpenClaw managed draft companion/u,
  );
  const spaced = edited.replace(/^(; OpenClaw managed draft companion.*\n)/mu, "$1\n");
  expect(removeManagedLlamaCppDraft(spaced, "chat")).not.toMatch(/spec-|n-gpu-layers/u);
  const kept = buildLlamaServerPreset(edited, {
    chatModel: { ...chatModel, draft: { recipe: draft } },
  });
  expect(kept.match(/^spec-type = /gmu)).toHaveLength(1);
  expect(kept).toContain("n-gpu-layers = all");
});

describe("managed embedding capacity defaults", () => {
  it.each([{ label: "np alias", global: "", section: "np = 2\n" }])(
    "keeps a preset $label slot count without shrinking its context",
    ({ global, section }) => {
      const existing = `version = 1\n\n${global}${EMBEDDING}\nmodel = /models/old.gguf\n${section}embedding = true\n`;
      const preset = refreshEmbedding(existing);
      expect(preset).not.toContain("parallel = 1");
      expect(preset).not.toContain("ctx-size");
      expect(preset).toContain(`${global}${EMBEDDING}\nmodel = /models/embedding.gguf\n${section}`);
      expect(preset).toContain("ubatch-size = 2048");
    },
  );

  it.each([
    {
      global: "[*]\nLLAMA_ARG_KV_UNIFIED_PER_SLOT = 8192\nLLAMA_ARG_UBATCH = 1024\n\n",
      section: "",
    },
  ])("keeps explicit context and physical batch settings", ({ global, section }) => {
    const existing = `version = 1\n\n${global}${EMBEDDING}\nmodel = /models/old.gguf\n${section}`;
    const preset = refreshEmbedding(existing);
    expect(preset).toContain(`${global}${EMBEDDING}\nmodel = /models/embedding.gguf\n${section}`);
    expect(preset).toContain("parallel = 1");
    expect(preset).not.toMatch(/ctx-size|ubatch-size/u);
  });

  it.each([{ label: "-np arg", serviceSettings: { args: ["-np", "3"] } }])(
    "keeps the router service's $label slot/context policy",
    ({ serviceSettings }) => {
      const preset = refreshEmbedding(undefined, { serviceSettings });
      expect(preset).not.toMatch(/parallel|ctx-size/u);
      expect(preset).toContain("ubatch-size = 2048");
    },
  );

  it.each(["--kv_unified_per_slot"])(
    "preserves native per-slot sizing from the service's %s option",
    (option) => {
      const preset = refreshEmbedding(undefined, {
        serviceSettings: { args: [option, "8192"] },
      });
      expect(preset).not.toContain("ctx-size");
      expect(preset).toContain("parallel = 1");
      expect(preset).toContain("ubatch-size = 2048");
    },
  );

  it.each([{ platform: "win32", key: "Llama_Arg_N_Parallel", expectedDefault: false }] as const)(
    "matches $platform environment names for $key",
    ({ platform, key, expectedDefault }) => {
      withMockedPlatform(platform, () => {
        const preset = refreshEmbedding(undefined, { serviceSettings: { env: { [key]: "4" } } });
        expect(preset.includes("parallel = 1")).toBe(expectedDefault);
        expect(preset.includes("ctx-size = 2048")).toBe(expectedDefault);
      });
    },
  );
});

describe("managed direct I/O load mode default", () => {
  const CHAT = "[chat]";
  const DIO = "load-mode = dio # OpenClaw default";
  const CHAT_MODEL = { mode: "configure", id: "chat", path: "/models/chat.gguf" } as const;
  // A preset this plugin already wrote with the default, followed by the embedding section.
  const WRITTEN =
    `version = 1\n\n${CHAT}\nmodel = /models/chat.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\n${DIO}\n\n` +
    `${EMBEDDING}\nmodel = /models/embedding.gguf\nembedding = true\n${CAPACITY}`;
  const WITHOUT_DIO = WRITTEN.replace(`${DIO}\n`, "");

  function configureChat(
    existing: string | undefined,
    options: Partial<LlamaServerPresetOptions> = {},
  ): string {
    return buildLlamaServerPreset(existing, {
      chatModel: CHAT_MODEL,
      embeddingModelPath: "/models/embedding.gguf",
      defaultDirectIo: true,
      ...options,
    });
  }

  function chatSection(preset: string): string {
    return preset.slice(preset.indexOf(CHAT), preset.indexOf(EMBEDDING));
  }

  it.each([true, false])("writes the default only when the server offers it (%s)", (offered) => {
    const preset = configureChat(undefined, { defaultDirectIo: offered });
    expect(preset).toBe(offered ? WRITTEN : WITHOUT_DIO);
    expect(preset.slice(preset.indexOf(EMBEDDING))).not.toContain("load-mode");
  });

  it("removes the managed line when the server no longer offers CUDA", () => {
    expect(configureChat(WRITTEN, { defaultDirectIo: false })).toBe(WITHOUT_DIO);
  });

  describe("while the answer is not known", () => {
    const unknown = (
      existing: string | undefined,
      options: Partial<LlamaServerPresetOptions> = {},
    ) => configureChat(existing, { defaultDirectIo: undefined, ...options });
    const OTHER = `[other]\nmodel = /models/other.gguf\n`;

    it("writes no line into a new section and adds none to a retained one", () => {
      expect(unknown(undefined)).toBe(WITHOUT_DIO);
      expect(unknown(WITHOUT_DIO)).toBe(WITHOUT_DIO);
    });

    it("keeps the line of each retained section, repeated or not, and adds none beside it", () => {
      expect(unknown(WRITTEN)).toBe(WRITTEN);
      const repeated = WRITTEN.replace(`${DIO}\n`, `${DIO}\n${DIO}\n`);
      expect(unknown(repeated)).toBe(repeated);
      const mixed = WRITTEN.replace(EMBEDDING, `${OTHER}\n${EMBEDDING}`);
      expect(unknown(mixed, { configuredChatModelIds: ["chat", "other"] })).toBe(mixed);
    });

    it.each([
      [
        "in the section",
        (preset: string) => preset.replace(`${DIO}\n`, `${DIO}\nmmap = true\n`),
        {},
      ],
      ["in [*]", (preset: string) => preset.replace(CHAT, `[*]\nload-mode = mmap\n\n${CHAT}`), {}],
      [
        "in the router's args",
        (preset: string) => preset,
        { serviceSettings: { args: ["-lm", "mmap"] } },
      ],
      [
        "in the service environment",
        (preset: string) => preset,
        { serviceSettings: { env: { LLAMA_ARG_LOAD_MODE: "mmap" } } },
      ],
    ] as const)("still removes the line for a user's choice %s", (_label, edit, options) => {
      const existing = edit(WRITTEN);
      const preset = unknown(existing, options);
      expect(preset).toBe(existing.replace(`${DIO}\n`, ""));
      // The same result as a known no and a known yes: the choice decides.
      expect(configureChat(existing, { defaultDirectIo: false, ...options })).toBe(preset);
      expect(configureChat(existing, options)).toBe(preset);
    });
  });

  describe("while a router is tracked for the preset", () => {
    const tracked = (
      existing: string | undefined,
      options: Partial<LlamaServerPresetOptions> = {},
    ) => configureChat(existing, { routerTracked: true, ...options });
    const OTHER = `[other]\nmodel = /models/other.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\n`;
    const BOTH = WITHOUT_DIO.replace(EMBEDDING, `${OTHER}\n${EMBEDDING}`);
    const ids = { configuredChatModelIds: ["chat", "other"] };

    it("adds no line to a retained section on a yes, and keeps one that is there", () => {
      expect(tracked(WITHOUT_DIO)).toBe(WITHOUT_DIO);
      expect(tracked(BOTH, ids)).toBe(BOTH);
      expect(tracked(WRITTEN)).toBe(WRITTEN);
      // Without a tracked router the same update adds it.
      expect(configureChat(WITHOUT_DIO)).toBe(WRITTEN);
    });

    it("gives the line to a section the update creates, on a yes only", () => {
      expect(tracked(undefined)).toBe(WRITTEN);
      const other = { mode: "configure", id: "other", path: "/models/other.gguf" } as const;
      const created = tracked(WITHOUT_DIO, { ...ids, chatModel: other });
      expect(created).toBe(BOTH.replace(OTHER, `${OTHER}${DIO}\n`));
      expect(tracked(WITHOUT_DIO, { ...ids, chatModel: other, defaultDirectIo: undefined })).toBe(
        BOTH,
      );
    });

    it("still removes the line on a no and for a user's choice", () => {
      expect(tracked(WRITTEN, { defaultDirectIo: false })).toBe(WITHOUT_DIO);
      expect(tracked(WRITTEN, { serviceSettings: { args: ["-lm", "mmap"] } })).toBe(WITHOUT_DIO);
      const chosen = WRITTEN.replace(`${DIO}\n`, `${DIO}\nmmap = true\n`);
      expect(tracked(chosen)).toBe(chosen.replace(`${DIO}\n`, ""));
    });

    it("retains a section that the request rebuilds outside the configured inventory", () => {
      const OCR = `[ocr]\nmodel = /models/ocr.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\n`;
      const absent = WITHOUT_DIO.replace(EMBEDDING, `${OCR}\n${EMBEDDING}`);
      const present = absent.replace(OCR, `${OCR}${DIO}\n`);
      // The selected model is not one of provider.models, so its section is deleted and rebuilt.
      const rebuild = {
        chatModel: { mode: "configure", id: "ocr", path: "/models/ocr.gguf" },
        configuredChatModelIds: ["chat"],
      } as const;
      // A late yes adds no line, and an unknown answer removes none.
      expect(tracked(absent, rebuild)).toBe(absent);
      expect(tracked(present, rebuild)).toBe(present);
      expect(configureChat(present, { ...rebuild, defaultDirectIo: undefined })).toBe(present);
      expect(configureChat(absent, { ...rebuild, defaultDirectIo: undefined })).toBe(absent);
      // A cold yes and a no decide as for any other section.
      expect(configureChat(absent, rebuild)).toBe(
        WRITTEN.replace(EMBEDDING, `${OCR}${DIO}\n\n${EMBEDDING}`),
      );
      expect(tracked(present, { ...rebuild, defaultDirectIo: false })).toBe(absent);
      // The user's load choice survives the rebuild and still removes the line.
      const chosen = present.replace(`${DIO}\n`, `${DIO}\nmmap = true\n`);
      expect(tracked(chosen, rebuild)).toBe(chosen.replace(`${DIO}\n`, ""));
      // On a no the section is rebuilt exactly as without the default.
      expect(tracked(chosen, { ...rebuild, defaultDirectIo: false })).toBe(absent);
      // Other settings of the deleted section stay discarded, as without the default.
      expect(tracked(present.replace(OCR, `${OCR}temp = 0.2\n`), rebuild)).toBe(present);
      // The section may come back under the name llama.cpp resolves it to.
      const alias = absent.replace("[ocr]", "[ocr:q4_k_m]");
      const renamed = { ...rebuild, chatModel: { ...rebuild.chatModel, id: "ocr:Q4_K_M" } };
      expect(tracked(alias, renamed)).toBe(absent.replace("[ocr]", "[ocr:Q4_K_M]"));
      const lower = { ...rebuild, chatModel: { ...rebuild.chatModel, id: "ocr:q4_k_m" } };
      expect(tracked(absent.replace("[ocr]", "[ocr:Q4_K_M]"), lower)).toBe(alias);
    });

    it("enumerates no settings of a retained section on an unchanged refresh", () => {
      const scans = vi.spyOn(String.prototype, "matchAll");
      try {
        expect(tracked(BOTH.replaceAll("jinja = true\n", `jinja = true\n${DIO}\n`), ids)).toContain(
          `${OTHER}${DIO}\n`,
        );
        const scanned = scans.mock.contexts.map(String);
        expect(scanned.filter((text) => /^\[(?:chat|other)\]/u.test(text))).toEqual([]);
      } finally {
        scans.mockRestore();
      }
    });

    it("treats a retained section that ends with a separator of spaces as with no answer", () => {
      const spaced = WITHOUT_DIO.replace(`jinja = true\n\n`, `jinja = true\n  \n`);
      expect(tracked(spaced)).not.toContain(DIO);
      expect(tracked(spaced)).toBe(configureChat(spaced, { defaultDirectIo: undefined }));
    });
  });

  it("gives media models and preserved chat sections the same default", () => {
    const media = {
      id: "ocr",
      path: "/models/ocr.gguf",
      projectorPath: "/models/ocr-mmproj.gguf",
    };
    const preset = configureChat(WITHOUT_DIO, {
      chatModel: { mode: "preserve" },
      mediaModels: [media],
    });
    expect(chatSection(preset)).toContain(`jinja = true\n${DIO}\n`);
    expect(preset.slice(preset.indexOf("[ocr]"))).toContain(`load-on-startup = false\n${DIO}\n`);
    expect(preset.slice(preset.indexOf(EMBEDDING))).not.toContain("load-mode");
    expect(configureChat(preset, { chatModel: { mode: "preserve" }, mediaModels: [media] })).toBe(
      preset,
    );
  });

  it("adds the default below the last line of a preset written before it existed", () => {
    const existing =
      "version = 1\n; user header comment\n\n[*]\nthreads = 8 ; mine\n\n" +
      `${CHAT}\nmodel = /models/old.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\nflash-attn = on\n\n` +
      `${EMBEDDING}\nmodel = /models/embedding.gguf\nembedding = true\n${CAPACITY}`;
    const preset = configureChat(existing);
    expect(preset).toBe(
      "version = 1\n; user header comment\n\n[*]\nthreads = 8 ; mine\n\n" +
        `${CHAT}\nmodel = /models/chat.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\nflash-attn = on\n${DIO}\n\n` +
        `${EMBEDDING}\nmodel = /models/embedding.gguf\nembedding = true\n${CAPACITY}`,
    );
    expect(configureChat(preset)).toBe(preset);
  });

  it.each([true, false])("leaves an unchanged preset byte-identical (%s)", (offered) => {
    const existing = offered ? WRITTEN : WITHOUT_DIO;
    expect(configureChat(existing, { defaultDirectIo: offered })).toBe(existing);
  });

  it("keeps CRLF and a missing final newline when adding or removing the line", () => {
    const crlf = WITHOUT_DIO.replaceAll("\n", "\r\n");
    const added = configureChat(crlf);
    expect(added).toBe(WRITTEN.replaceAll("\n", "\r\n"));
    expect(configureChat(added, { defaultDirectIo: false })).toBe(crlf);

    // The chat section comes last here, so its final line has no newline.
    const unterminated = (dio: boolean) =>
      `version = 1\n\n${EMBEDDING}\nmodel = /models/embedding.gguf\nembedding = true\n${CAPACITY}\n` +
      `${CHAT}\nmodel = /models/chat.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true${dio ? `\n${DIO}` : ""}`;
    expect(configureChat(unterminated(false))).toBe(WRITTEN);
    expect(configureChat(unterminated(true), { defaultDirectIo: false })).toBe(WITHOUT_DIO);
  });

  it("keeps the line ending of the user's last line when appending a missing setting", () => {
    // A CRLF file whose chat section ends with a comment the user terminated with LF.
    const existing = `version = 1\r\n\r\n${CHAT}\r\nmodel = /models/chat.gguf\r\n; mine\n`;
    for (const defaultDirectIo of [false, true]) {
      const preset = configureChat(existing, { defaultDirectIo });
      expect(preset).toContain("; mine\nctx-size = 65536\r\n");
      expect(preset).not.toContain("; mine\r\n");
    }
  });

  it("collapses repeated managed lines to one", () => {
    const repeated = WRITTEN.replace(`${DIO}\n`, `${DIO}\nflash-attn = on\n${DIO}\n`);
    expect(configureChat(repeated)).toBe(WRITTEN.replace(`${DIO}\n`, `${DIO}\nflash-attn = on\n`));
  });

  it("adds the line above a separator of spaces and tabs", () => {
    const existing = WITHOUT_DIO.replace(`jinja = true\n\n`, `jinja = true\n \t\n`);
    const without = configureChat(existing, { defaultDirectIo: false });
    const preset = configureChat(existing);
    expect(without).toContain(`jinja = true\n \t\n`);
    expect(preset).toBe(without.replace(`jinja = true\n`, `jinja = true\n${DIO}\n`));
    expect(configureChat(preset, { defaultDirectIo: false })).toBe(without);
  });

  it("adds the line above that separator when ordinary settings are missing too", () => {
    const existing = `${CHAT}\nmodel = /models/chat.gguf\n \t\n[next]\nmodel = /models/next.gguf\n`;
    const chatRows = (defaultDirectIo: boolean) => {
      const preset = configureChat(existing, { defaultDirectIo });
      return preset.slice(preset.indexOf(CHAT), preset.indexOf("[next]")).split("\n");
    };
    const rows = chatRows(true);
    expect(rows.indexOf(DIO)).toBe(2);
    expect(rows.indexOf(" \t")).toBe(3);
    expect(rows.filter((row) => row === DIO)).toHaveLength(1);
    // Only the new line moves: the ordinary settings land where they do without the default.
    expect(rows.filter((row) => row !== DIO)).toEqual(chatRows(false));
  });

  it("appends missing ordinary settings above a plain blank line, then the default", () => {
    const existing = `${CHAT}\nmodel = /models/chat.gguf\n\n[next]\nmodel = /models/next.gguf\n`;
    expect(configureChat(existing)).toContain(
      `${CHAT}\nmodel = /models/chat.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\n${DIO}\n\n[next]`,
    );
  });

  it("scans no retained section on a refresh that neither has nor writes the default", () => {
    // 512 retained models, about 96 KB: the catalog size the review measured.
    const catalog =
      "version = 1\n\n" +
      Array.from(
        { length: 512 },
        (_, index) =>
          `[chat-${String(index).padStart(3, "0")}]\nmodel = /models/chat-${index}.gguf\nctx-size = 8192\njinja = true\n` +
          "n-predict = 2048\nthreads = 6\nparallel = 1\nflash-attn = on\n" +
          "; Local model settings, maintained between router reloads.\n",
      ).join("\n");
    const refresh = (defaultDirectIo: boolean) =>
      buildLlamaServerPreset(catalog, {
        chatModel: { mode: "preserve" },
        mediaModels: [],
        defaultDirectIo,
      });
    expect(refresh(false)).toBe(catalog);
    expect(refresh(true).match(/^load-mode = dio # OpenClaw default$/gmu)).toHaveLength(512);
    // The fastest of nine samples: a busy machine only ever adds time.
    const fastest = (defaultDirectIo: boolean) =>
      Math.min(
        ...Array.from({ length: 9 }, () => {
          const start = performance.now();
          for (let round = 0; round < 8; round++) {
            refresh(defaultDirectIo);
          }
          return performance.now() - start;
        }),
      );
    fastest(false);
    fastest(true);
    // Writing the default scans every section (about 11x here). Without the default the refresh
    // must cost under a third of that; with the scans it costs the same.
    expect(fastest(false) * 3).toBeLessThan(fastest(true));
  });

  // The first is what an operator wrote before this default existed: only the marked line is
  // the plugin's.
  it.each([
    "load-mode = dio",
    "load-mode = dio # mine",
    "load-mode = dio ; mine",
    "load-mode=dio",
    "load-mode = dio  ",
    "load-mode\t= dio",
  ])("keeps the user's line %j as their choice", (setting) => {
    const existing = WRITTEN.replace(DIO, setting);
    expect(configureChat(existing, { defaultDirectIo: false })).toBe(existing);
    expect(configureChat(existing, { defaultDirectIo: undefined })).toBe(existing);
    expect(configureChat(existing)).toBe(existing);
  });

  it("removes only its own marked line beside the user's unmarked one", () => {
    const existing = WRITTEN.replace(DIO, `load-mode = dio\n${DIO}`);
    for (const defaultDirectIo of [true, false, undefined]) {
      expect(configureChat(existing, { defaultDirectIo })).toBe(
        WRITTEN.replace(DIO, "load-mode = dio"),
      );
    }
  });

  // b10809 common/arg.cpp:2691-2735 (options), 125-136 and 233-245 (LLAMA_ARG_NO_* names).
  const PRESET_KEYS = [
    "load-mode = mmap",
    "lm = none",
    "LLAMA_ARG_LOAD_MODE = mlock",
    "mlock = true",
    "LLAMA_ARG_MLOCK = true",
    "mmap = true",
    "no-mmap = true",
    "LLAMA_ARG_MMAP = false",
    "LLAMA_ARG_NO_MMAP = true",
    "dio = false",
    "direct-io = true",
    "ndio = true",
    "no-direct-io = true",
    "LLAMA_ARG_DIO = false",
    "LLAMA_ARG_NO_DIO = true",
  ];

  it.each(PRESET_KEYS)("keeps the model section's %s and drops the default", (setting) => {
    const existing = WRITTEN.replace(`${DIO}\n`, `${DIO}\n${setting}\n`);
    expect(configureChat(existing)).toBe(
      WITHOUT_DIO.replace("jinja = true\n", `jinja = true\n${setting}\n`),
    );
    expect(
      configureChat(WITHOUT_DIO.replace("jinja = true\n", `jinja = true\n${setting}\n`)),
    ).not.toContain(DIO);
  });

  it.each(["load-mode = mmap ; mine", "load-mode = none", "lm = dio"])(
    "never touches the user's own section value %s",
    (setting) => {
      const existing = WRITTEN.replace(DIO, setting);
      expect(configureChat(existing)).toBe(existing);
      expect(configureChat(existing, { defaultDirectIo: false })).toBe(existing);
    },
  );

  it("reads the user's choice from a section named with a quantization alias", () => {
    const preset = configureChat("version = 1\n\n[org/chat:q4_k_m]\nmmap = true\n", {
      chatModel: { mode: "configure", id: "org/chat:Q4_K_M", path: "/models/chat.gguf" },
    });
    expect(preset).toContain("[org/chat:q4_k_m]\nmmap = true\nmodel = /models/chat.gguf\n");
    expect(preset).not.toContain(DIO);
  });

  it.each(PRESET_KEYS)("drops the default after %s is added to [*]", (setting) => {
    const global = `version = 1\n\n[*]\n${setting}\n\n`;
    const preset = configureChat(WRITTEN.replace("version = 1\n\n", global));
    expect(preset).toBe(WITHOUT_DIO.replace("version = 1\n\n", global));
  });

  it.each([
    ["-lm", "mmap"],
    ["--load-mode", "none"],
    ["--load_mode", "mmap"],
    ["--mlock"],
    ["--mmap"],
    ["--no-mmap"],
    ["--no_mmap"],
    ["-dio"],
    ["--direct-io"],
    ["-ndio"],
    ["--no-direct-io"],
    // A custom router command may take the value in the same argument.
    ["--load-mode=mmap"],
    ["--load_mode=none"],
    ["-lm=mmap"],
    ["--alias", "chat", "--load-mode=mmap"],
  ])("drops the default for the router service's %s option", (...args) => {
    expect(configureChat(WRITTEN, { serviceSettings: { args } })).toBe(WITHOUT_DIO);
  });

  // b10809 common/arg.cpp:815-865 (b12774: 832-893): an option that takes a value reads the next
  // argument. --defrag-thold exists only in b10809, the two options after it only in b12774.
  it.each([
    ["--defrag-thold", "--mmap"],
    ["--models-memory-margin", "--no-mmap"],
    ["--spec-draft-sampling", "--mmap"],
    ["--reverse-prompt", "--mmap"],
    ["--chat-template", "--mmap"],
    ["-r", "--no-mmap"],
    ["--reverse_prompt", "-dio"],
    ["--alias", "--mlock"],
    ["--reasoning-budget-message", "--mmap"],
    ["--log-file", "--no-mmap"],
    ["--api-key", "--mmap"],
    ["--control-vector-layer-range", "--mmap", "--no-mmap"],
    ["--alias", "--load-mode=mmap"],
  ])("keeps the default when %s takes %s as its value", (...args) => {
    expect(configureChat(WRITTEN, { serviceSettings: { args } })).toBe(WRITTEN);
  });

  it.each([
    ["--reasoning-budget-message", "--alias", "--mmap"],
    ["--log-file", "--alias", "--no-mmap"],
    ["--log_file", "-r", "-dio"],
    ["--control-vector-layer-range", "-a", "-a", "--mmap"],
    ["--reverse-prompt", "stop", "--mmap"],
    ["-r", "-r", "--mmap"],
    ["--ctx-size", "4096", "--no-mmap"],
    ["--metrics", "--no-mmap"],
    ["--chat-template", "chatml", "-lm", "mmap"],
  ])("still reads a load switch after another option: %s %s", (...args) => {
    expect(configureChat(WRITTEN, { serviceSettings: { args } })).toBe(WITHOUT_DIO);
  });

  it.each([
    ["LLAMA_ARG_LOAD_MODE", "mmap"],
    ["LLAMA_ARG_MLOCK", "1"],
    ["LLAMA_ARG_MMAP", "false"],
    ["LLAMA_ARG_NO_MMAP", "1"],
    ["LLAMA_ARG_DIO", "0"],
    ["LLAMA_ARG_NO_DIO", "1"],
  ])("drops the default for %s=%s in the router service environment", (key, value) => {
    expect(configureChat(WRITTEN, { serviceSettings: { env: { [key]: value } } })).toBe(
      WITHOUT_DIO,
    );
  });

  it("matches a Windows environment name case-insensitively", () => {
    withMockedPlatform("win32", () => {
      const env = { llama_arg_no_mmap: "1" };
      expect(configureChat(WRITTEN, { serviceSettings: { env } })).toBe(WITHOUT_DIO);
    });
  });
});

describe("managed embedding capacity through server preparation", () => {
  async function prepareCandidatePreset(root: string, activePreset: string): Promise<string> {
    const runtime = await prepareManagedLlamaServer({
      localService: {
        command: path.join(root, "custom-server"),
        args: ["--models-preset", activePreset, "--parallel", "4"],
        env: { LLAMA_ARG_N_PARALLEL: "4" },
      },
      isolated: true,
      chatModel: { mode: "remove" },
      embeddingModelPath: "/models/embedding.gguf",
      port: 19_437,
    });
    const candidatePreset = String(runtime.args[runtime.args.indexOf("--models-preset") + 1]);
    expect(candidatePreset).not.toBe(activePreset);
    return await fs.readFile(candidatePreset, "utf8");
  }

  it("bounds an isolated candidate without changing the active preset or adopting its settings", async () => {
    const root = tempDirs.make("llama-server-candidate-slots-");
    const activePreset = path.join(root, "models.ini");
    await fs.writeFile(activePreset, "version = 1\n");
    expect(await prepareCandidatePreset(root, activePreset)).toContain(CAPACITY);
    expect(await fs.readFile(activePreset, "utf8")).toBe("version = 1\n");
  });

  it.each(["service", "process"])("keeps slot settings from the %s environment", async (source) => {
    if (source === "process") {
      vi.stubEnv("LLAMA_ARG_N_PARALLEL", "4");
    }
    const root = tempDirs.make("llama-server-environment-slots-");
    const presetPath = path.join(root, "custom.ini");
    await fs.writeFile(presetPath, `version = 1\n\n${EMBEDDING}\nmodel = /models/old.gguf\n`);
    await prepareManagedLlamaServer({
      localService: {
        command: path.join(root, "custom-server"),
        args: ["--models-preset", presetPath],
        ...(source === "service" ? { env: { LLAMA_ARG_N_PARALLEL: "4" } } : {}),
      },
      chatModel: { mode: "remove" },
      embeddingModelPath: "/models/embedding.gguf",
      port: 19_436,
    });
    expect(await fs.readFile(presetPath, "utf8")).not.toMatch(/parallel|ctx-size/u);
    if (source === "process") {
      expect(await prepareCandidatePreset(root, presetPath)).not.toMatch(/parallel|ctx-size/u);
    }
  });
});
