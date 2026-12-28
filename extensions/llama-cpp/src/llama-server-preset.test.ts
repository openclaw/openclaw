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

it("adds an on-demand media route without changing the existing text preset", () => {
  const text = refreshEmbedding(undefined);
  const options = { embeddingProjectorPath: "/models/media.gguf" };
  const media = refreshEmbedding(text, options);
  expect(text).not.toContain("mmproj");
  expect(media).toContain(text.slice(text.indexOf(EMBEDDING)));
  expect(media).toContain("[embeddinggemma-2-media]");
  expect(media).toContain("\ndevice = none\nmmproj-device = none\n");
  expect(media.slice(media.indexOf(EMBEDDING))).not.toContain("device =");
  const tuned = media.replace("load-on-startup = false", "threads = 3\nload-on-startup = false");
  expect(refreshEmbedding(tuned, options)).toBe(tuned);
  expect(media).toContain("mmproj = /models/media.gguf");
  expect(media).toContain("load-on-startup = false");
  expect(refreshEmbedding(media, options)).toBe(media);
  expect(refreshEmbedding(media)).toBe(media);
  expect(refreshEmbedding(media, { embeddingModelPath: "/models/legacy.gguf" })).not.toContain(
    "mmproj",
  );
  expect(() =>
    refreshEmbedding(text + "\n[embeddinggemma-2-media]\nmodel = mine.gguf\n", options),
  ).toThrow(/embeddinggemma-2-media.*conflicts.*different ID.*turn off media indexing/u);
});

it.each([
  ["pooling = last", "pooling = mean"],
  ["LLAMA_ARG_POOLING = last", ""],
  ["", "pooling = mean"],
  ["pooling = last\nLLAMA_ARG_POOLING = mean", "pooling = last"],
])("rejects ambiguous or incompatible embedding pooling (%s / %s)", (text, media) => {
  const options = { embeddingProjectorPath: "/models/media.gguf" };
  const existing = refreshEmbedding(undefined, options)
    .replace(EMBEDDING, `${EMBEDDING}\n${text}`)
    .replace("[embeddinggemma-2-media]", `[embeddinggemma-2-media]\n${media}`);
  expect(() => refreshEmbedding(existing, options)).toThrow(/pooling.*text.*media/u);
  expect(refreshEmbedding(existing)).toContain(`${EMBEDDING}\n${text}`);
});

it.each([
  "rope-freq-base",
  "LLAMA_ARG_ROPE_FREQ_BASE",
  "override-kv",
  "lora",
  "control-vector",
  "embd-normalize",
])("rejects a route-specific %s override before mixing text and media vectors", (key) => {
  const options = { embeddingProjectorPath: "/models/media.gguf" };
  const preset = refreshEmbedding(undefined, options);
  for (const section of [EMBEDDING, "[embeddinggemma-2-media]"]) {
    const existing = preset.replace(section, `${section}\n${key} = 10000`);
    expect(() => refreshEmbedding(existing, options)).toThrow(/embedding.*preset/u);
    expect(refreshEmbedding(existing)).toContain(`${key} = 10000`);
  }
});

it("points operators to shared settings and cache reset without printing preset values", () => {
  const existing = `${EMBEDDING}\ncontrol-vector = /private/adapter.gguf\n`;
  expect(() =>
    refreshEmbedding(existing, { embeddingProjectorPath: "/models/media.gguf" }),
  ).toThrow(/^(?!.*private).*control-vector.*shared.*memory reset.*memory index/u);
});

it("keeps matching and shared pooling while ignoring unrelated chat settings", () => {
  const options = {
    embeddingProjectorPath: "/models/media.gguf",
    chatModel: { mode: "preserve" },
  } as const;
  const shared = "version = 1\n[*]\npooling = mean\n\n[chat]\npooling = cls\n";
  const preset = refreshEmbedding(shared, options);
  expect(preset).toContain(shared);
  const matching = preset
    .replace(EMBEDDING, `${EMBEDDING}\npooling = last # same`)
    .replace("[embeddinggemma-2-media]", "[embeddinggemma-2-media]\nLLAMA_ARG_POOLING = last");
  expect(refreshEmbedding(matching, options)).toBe(matching);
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
  const DIO = "load-mode = dio # OpenClaw default";
  const GLOBAL = "[*]\nthreads = 8\n\n";
  // [*] and the embedding section never get the line: every expected preset pins them.
  const WRITTEN =
    `version = 1\n\n${GLOBAL}[chat]\nmodel = /models/chat.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\n${DIO}\n\n` +
    `${EMBEDDING}\nmodel = /models/embedding.gguf\nembedding = true\n${CAPACITY}`;
  const WITHOUT = WRITTEN.replace(`${DIO}\n`, "");
  const configureChat = (
    existing: string | undefined,
    options: Partial<LlamaServerPresetOptions> = {},
  ) =>
    buildLlamaServerPreset(existing, {
      chatModel: { mode: "configure", id: "chat", path: "/models/chat.gguf" },
      embeddingModelPath: "/models/embedding.gguf",
      ...options,
    });

  it.each([
    ["a yes adds it to a new section", undefined, true, WRITTEN],
    ["a yes adds it to a retained section", WITHOUT, true, WRITTEN],
    ["a no adds none", undefined, false, WITHOUT],
    ["a no removes it", WRITTEN, false, WITHOUT],
    ["an unknown answer adds none", undefined, undefined, WITHOUT],
    ["a cold start discards an unverified default", WRITTEN, undefined, WITHOUT],
  ])("%s, then leaves the preset as it is", (_name, existing, answer, expected) => {
    const preset = configureChat(existing, { defaultDirectIo: answer });
    expect(preset).toBe(existing === undefined ? expected.replace(GLOBAL, "") : expected);
    expect(configureChat(preset, { defaultDirectIo: answer })).toBe(preset);
  });

  const after = (line: string) => (preset: string) =>
    preset.replace("jinja = true\n", `jinja = true\n${line}\n`);
  const args = (...list: string[]) => ({ serviceSettings: { args: list } });
  const CHOICES: [string, (preset: string) => string, Partial<LlamaServerPresetOptions>][] = [
    ["an unmarked load-mode = dio in the section", after("load-mode = dio"), {}],
    ["lm = none in [*]", (preset) => preset.replace("[*]\n", "[*]\nlm = none\n"), {}],
    ["-lm mmap in the router's args", (preset) => preset, args("-lm", "mmap")],
    ["--load-mode=mmap in the router's args", (preset) => preset, args("--load-mode=mmap")],
  ];
  // Also while a router reads the preset, where a yes leaves retained sections as they are.
  it.each(CHOICES)("leaves the load mode to the operator: %s", (_name, edit, options) => {
    for (const existing of [WRITTEN, WITHOUT]) {
      for (const routerTracked of [false, true]) {
        const preset = configureChat(edit(existing), {
          ...options,
          defaultDirectIo: true,
          routerTracked,
        });
        expect(preset).toBe(edit(WITHOUT));
      }
    }
  });

  it("keeps the load settings of a section a request rebuilds outside the inventory", () => {
    // [chat] is not in the inventory, so the request deletes and rebuilds it.
    const rebuild = { configuredChatModelIds: ["other"] };
    expect(configureChat(WITHOUT, { ...rebuild, defaultDirectIo: true, routerTracked: true })).toBe(
      WITHOUT,
    );
    expect(
      configureChat(WRITTEN, { ...rebuild, routerTracked: true, defaultDirectIo: undefined }),
    ).toBe(WRITTEN);
    const chosen = after("load-mode = mmap")(WITHOUT);
    expect(configureChat(chosen, { ...rebuild, defaultDirectIo: true })).toBe(chosen);
    expect(configureChat(chosen, { ...rebuild, defaultDirectIo: false })).toBe(chosen);
    // llama.cpp reads the alias whose raw name sorts last: [chat:q4], not [chat:Q4]. A load
    // setting also counts under its short name.
    const aliases = configureChat("[chat:Q4]\nmlock = true\n\n[chat:q4]\nlm = mmap\n", {
      ...rebuild,
      defaultDirectIo: true,
      chatModel: { mode: "configure", id: "chat:Q4", path: "/models/chat.gguf" },
    });
    expect(aliases).toContain("\nlm = mmap\n");
    expect(aliases).not.toMatch(/mlock|# OpenClaw/u);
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

describe("settings appended to a model section", () => {
  const configureChat = (existing: string) =>
    buildLlamaServerPreset(existing, {
      chatModel: { mode: "configure", id: "chat", path: "/models/chat.gguf" },
      embeddingModelPath: "/models/embedding.gguf",
    });

  it("adds missing settings above the blank line that ends the section", () => {
    const existing = "[chat]\nmodel = /models/chat.gguf\n\n[next]\nmodel = /models/next.gguf\n";
    expect(configureChat(existing)).toContain(
      "[chat]\nmodel = /models/chat.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\n\n[next]",
    );
  });

  it("keeps the line ending of the user's last line", () => {
    const existing = "version = 1\r\n\r\n[chat]\r\nmodel = /models/chat.gguf\r\n; mine\n";
    expect(configureChat(existing)).toContain("; mine\nctx-size = 65536\r\n");
  });

  it("adds the draft companion above the blank line that ends the section", () => {
    const draft = LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.draft)!.draft!;
    const preset = buildLlamaServerPreset(
      "[chat]\nmodel = /models/chat.gguf\nctx-size = 65536\nn-predict = 2048\njinja = true\n\n[next]\n",
      {
        chatModel: {
          mode: "configure",
          id: "chat",
          path: "/models/chat.gguf",
          draft: { recipe: draft, path: path.join("/models", draft.artifact.fileName) },
        },
        embeddingModelPath: "/models/embedding.gguf",
      },
    );
    const chat = preset.slice(preset.indexOf("[chat]"), preset.indexOf("[next]"));
    expect(chat).toMatch(/^jinja = true\n; OpenClaw managed draft companion/mu);
    expect(chat).toMatch(/\n; End of OpenClaw managed draft companion\n\n$/u);
  });
});
