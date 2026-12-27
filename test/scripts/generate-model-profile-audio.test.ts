import { expectDefined } from "@openclaw/normalization-core/expect";
import JSON5 from "json5";
import { afterEach, expect, it, vi } from "vitest";
import {
  generateModelProfileModules,
  type ProfileSource,
} from "../../scripts/generate-model-profile-base.mjs";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) =>
      files.get(String(args[0])) ?? actual.readFileSync(...args),
  };
});
afterEach(() => files.clear());

const root = new URL("../../", import.meta.url);
const speechSource = "extensions/openai/model-profiles/speech.yml";
const transcriptionSource = "extensions/openai/model-profiles/realtime-transcription.yml";
const sources = [
  ["OPENAI_SPEECH", speechSource, { provider: "openai", task: "speech-synthesis" }],
  [
    "OPENAI_REALTIME_TRANSCRIPTION",
    transcriptionSource,
    {
      provider: "openai",
      task: "transcription",
      classId: "openclaw:openai-realtime-transcription",
    },
  ],
] as const satisfies readonly ProfileSource[];
const boundedSpeech = [
  "OPENAI_SPEECH",
  speechSource,
  { ...sources[0][2], speed: [0.5, 2] },
] as const satisfies ProfileSource;
const hostSpeech = [
  "OPENAI_SPEECH",
  speechSource,
  { ...sources[0][2], target: "host" },
] as const satisfies ProfileSource;
const elevenLabsSpeech = [
  "ELEVENLABS_SPEECH",
  "extensions/elevenlabs/model-profiles/speech.yml",
] as const satisfies ProfileSource;
const talk = [
  "TALK",
  "extensions/studio/model-profiles/talk.yml",
  { provider: "speaker", task: "realtime", classId: "openclaw:talk", mode: "conversation" },
] as const satisfies ProfileSource;
const delegation = [
  talk[0],
  talk[1],
  { ...talk[2], mode: "delegation" },
] as const satisfies ProfileSource;
const duplex = [
  talk[0],
  talk[1],
  { ...talk[2], audio: "pcm16-mono" },
] as const satisfies ProfileSource;
const stt = [
  "STT",
  "extensions/studio/model-profiles/stt.yml",
  {
    provider: "listener",
    task: "transcription",
    classId: "openclaw:listen",
    segmentation: "endpointing",
  },
] as const satisfies ProfileSource;
const inputOnly = [
  "INPUT",
  "extensions/studio/model-profiles/input.yml",
  { ...stt[2], segmentation: "provider" },
] as const satisfies ProfileSource;
const batch = [
  "BATCH",
  "extensions/studio/model-profiles/batch.yml",
  {
    provider: "file-listener",
    task: "transcription",
    classId: "openclaw:file-transcription",
    mode: "batch",
  },
] as const satisfies ProfileSource;
const commit = [
  "COMMIT",
  "extensions/studio/model-profiles/commit.yml",
  {
    provider: "live-listener",
    task: "transcription",
    classId: "openclaw:live-transcription",
    segmentation: "commit-strategy",
  },
] as const satisfies ProfileSource;
const batchPrompt = { mode: "batch", prompt: { text: "Transcribe the complete recording." } };
const commitStrategy = { mode: "streaming", segmentation: { mode: "server-vad" } };
const baseSpec = {
  "openclaw.ai": {
    schemaVersion: 1,
    embedded: {
      chat: { defaults: { tools: { toolSearch: { enabled: true, mode: "tools" } } } },
    },
  },
};
const synthesis = { voice: "ember" };
const transcription = {
  mode: "streaming",
  inputAudio: { encoding: "g711_ulaw", sampleRateHz: 8000, channels: 1 },
  segmentation: { mode: "server-vad", threshold: 0, prefixPaddingMs: 0, silenceDurationMs: 1250 },
};
const streamingInput = { mode: "streaming", inputAudio: transcription.inputAudio };

const turnDetection = {
  mode: "server-vad",
  threshold: 0,
  prefixPaddingMs: 0,
  silenceDurationMs: 750,
};
const realtime = { mode: "conversation", voice: "sapphire", turnDetection };
const duplexAudio = {
  mode: "conversation",
  inputAudio: { encoding: "pcm16", sampleRateHz: 24000, channels: 1 },
  outputAudio: { encoding: "pcm16", sampleRateHz: 24000, channels: 1 },
};
const endpointing = { mode: "streaming", segmentation: { mode: "endpointing", endpointingMs: 0 } };

function resource(name: string, overrides: Record<string, unknown>) {
  return {
    apiVersion: "agentprofiles.io/v2",
    kind: "AgentProfile",
    metadata: { namespace: "openclaw", name },
    ...overrides,
  };
}

function speechSpec(settings: Record<string, unknown>) {
  return { common: { behavior: { synthesis: settings } } };
}

function generateElevenLabsSpeech(speed: number | undefined, outputFormat: string) {
  const speech = resource("elevenlabs-speech", {
    extends: "openclaw/base",
    appliesTo: { providers: ["elevenlabs"], runtimes: ["embedded"], tasks: ["speech-synthesis"] },
    spec: speechSpec({ ...synthesis, speed, outputFormat }),
  });
  files.set(new URL(elevenLabsSpeech[1], root).href, JSON.stringify(speech));
  return generateModelProfileModules();
}

function generateAudio(
  overrides: Partial<
    Record<"base" | "speech" | "transcription" | "manifest", Record<string, unknown>>
  > = {},
  inventory: readonly ProfileSource[] = sources,
) {
  const fixtures = {
    "src/agents/model-profiles/base.yml": resource("base", { spec: baseSpec, ...overrides.base }),
    [speechSource]: resource("synthetic-speech", {
      extends: "openclaw/base",
      appliesTo: { providers: ["openai"], runtimes: ["embedded"], tasks: ["speech-synthesis"] },
      spec: { common: { behavior: { synthesis } } },
      ...overrides.speech,
    }),
    [transcriptionSource]: resource("synthetic-transcription", {
      extends: "openclaw/base",
      appliesTo: {
        providers: ["openai"],
        runtimes: ["embedded"],
        tasks: ["transcription"],
        classes: ["openclaw:openai-realtime-transcription"],
      },
      spec: { common: { behavior: { transcription } } },
      ...overrides.transcription,
    }),
    "extensions/openai/openclaw.plugin.json": {
      id: "openai",
      providers: ["openai"],
      contracts: { speechProviders: ["openai"], realtimeTranscriptionProviders: ["openai"] },
      ...overrides.manifest,
    },
  };
  for (const [path, value] of Object.entries(fixtures)) {
    files.set(new URL(path, root).href, JSON.stringify(value));
  }
  return generateModelProfileModules(inventory);
}

function generateStream(
  source:
    | typeof talk
    | typeof delegation
    | typeof stt
    | typeof inputOnly
    | typeof batch
    | typeof commit,
  settings: Record<string, unknown>,
  options: {
    parent?: Record<string, unknown>;
    profile?: Record<string, unknown>;
    contracts?: Record<string, string[]>;
    inventory?: readonly ProfileSource[];
  } = {},
) {
  const [, path, route] = source;
  const { provider, task, classId } = route;
  const spec = (value: Record<string, unknown>) => ({ common: { behavior: { [task]: value } } });
  files.set(
    new URL(path, root).href,
    JSON.stringify(
      resource(`studio-${task}`, {
        extends: "openclaw/base",
        appliesTo: {
          providers: [provider],
          runtimes: ["embedded"],
          tasks: [task],
          classes: [classId],
        },
        spec: spec(settings),
        ...options.profile,
      }),
    ),
  );
  files.set(
    new URL("extensions/studio/openclaw.plugin.json", root).href,
    JSON.stringify({
      id: "studio",
      contracts: options.contracts ?? {
        realtimeVoiceProviders: ["speaker"],
        realtimeTranscriptionProviders: ["listener", "live-listener"],
        mediaUnderstandingProviders: ["file-listener"],
      },
    }),
  );
  return generateAudio(
    options.parent ? { base: { spec: { ...baseSpec, ...spec(options.parent) } } } : {},
    options.inventory ?? [source],
  );
}

it("projects explicit audio leaves only into plugin constants without publishing profiles or defaults", async () => {
  const outputs = await generateAudio();
  expect([...outputs.keys()].toSorted()).toEqual([
    "extensions/openai/model-profiles/realtime-transcription.generated.ts",
    "extensions/openai/model-profiles/speech.generated.ts",
    "src/agents/model-profiles/base.generated.ts",
    "src/plugins/provider-manifest-defaults.generated.ts",
  ]);
  expect(outputs.get("extensions/openai/model-profiles/speech.generated.ts")).toContain(
    'export const OPENAI_SPEECH_DEFAULTS = { voice: "ember" } as const;',
  );
  expect(outputs.get("extensions/openai/model-profiles/realtime-transcription.generated.ts")).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const OPENAI_REALTIME_TRANSCRIPTION_DEFAULTS = {
  inputAudio: { encoding: "g711_ulaw", sampleRateHz: 8000, channels: 1 },
  segmentation: { mode: "server-vad", threshold: 0, prefixPaddingMs: 0, silenceDurationMs: 1250 },
} as const;
`,
  );
  expect(outputs.get("src/plugins/provider-manifest-defaults.generated.ts")).toContain(
    "export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [] as const;",
  );
  const unassociated = await generateAudio({}, []);
  expect([...unassociated.keys()].toSorted()).toEqual([
    "src/agents/model-profiles/base.generated.ts",
    "src/plugins/provider-manifest-defaults.generated.ts",
  ]);
});

it("emits one host speech constant under the profile name without a chat binding", async () => {
  const outputs = await generateAudio({}, [hostSpeech, sources[1]]);
  const host = "src/agents/model-profiles/synthetic-speech.generated.ts";
  const table = "src/plugins/provider-manifest-defaults.generated.ts";
  expect([...outputs.keys()].toSorted()).toEqual([
    "extensions/openai/model-profiles/realtime-transcription.generated.ts",
    "src/agents/model-profiles/base.generated.ts",
    host,
    table,
  ]);
  expect(outputs.get(host)).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const OPENAI_SPEECH_DEFAULTS = { voice: "ember" } as const;
`,
  );
  expect(outputs.get(table)).toContain(
    "export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [] as const;",
  );
});

it("rejects a host speech constant that would overwrite the base profile", async () => {
  await expect(
    generateAudio({ speech: { metadata: { namespace: "other", name: "base" } } }, [hostSpeech]),
  ).rejects.toThrow("Duplicate model profile output src/agents/model-profiles/base.generated.ts");
});

it.each(["plugin-bindings", "public-ids"])(
  "keeps host speech data from replacing %s",
  async (name) => {
    const speech = resource(name, {
      extends: "openclaw/base",
      appliesTo: { providers: ["gradium"], runtimes: ["embedded"], tasks: ["speech-synthesis"] },
      spec: speechSpec({ ...synthesis, outputFormat: "wav" }),
    });
    files.set(
      new URL("extensions/gradium/model-profiles/speech.yml", root).href,
      JSON.stringify(speech),
    );
    await expect(generateModelProfileModules()).rejects.toThrow(
      `Duplicate model profile output src/agents/model-profiles/${name}.generated.ts`,
    );
  },
);

it("rejects arbitrary speech output paths and host targets for transcription", async () => {
  for (const [source, target] of [
    [sources[0], "../elsewhere"],
    [sources[1], "host"],
  ] as const) {
    const association = { ...source[2] };
    Object.assign(association, { target });
    await expect(generateAudio({}, [[source[0], source[1], association]])).rejects.toThrow(
      "Invalid profile defaults target",
    );
  }
});

it("accepts a speech-only plugin with a different registered provider ID", async () => {
  const source = "extensions/synthetic/model-profiles/voice.yml";
  files.set(
    new URL(source, root).href,
    JSON.stringify(
      resource("test-voice", {
        extends: "openclaw/base",
        appliesTo: { providers: ["speaker"], runtimes: ["embedded"], tasks: ["speech-synthesis"] },
        spec: { common: { behavior: { synthesis: { voice: "sapphire" } } } },
      }),
    ),
  );
  files.set(
    new URL("extensions/synthetic/openclaw.plugin.json", root).href,
    JSON.stringify({
      id: "synthetic",
      contracts: { speechProviders: ["speaker"] },
    }),
  );
  const outputs = await generateAudio({}, [
    ["SYNTHETIC", source, { provider: "speaker", task: "speech-synthesis" }],
  ]);
  expect(outputs.get("extensions/synthetic/model-profiles/voice.generated.ts")).toContain(
    'export const SYNTHETIC_DEFAULTS = { voice: "sapphire" } as const;',
  );
});

it.each([
  undefined,
  { providers: ["openai"], tasks: ["speech-synthesis"] },
  { providers: ["openai"], runtimes: ["native"], tasks: ["speech-synthesis"] },
  { providers: ["openai"], runtimes: ["embedded", "native"], tasks: ["speech-synthesis"] },
  { providers: ["other"], runtimes: ["embedded"], tasks: ["speech-synthesis"] },
  { providers: ["openai"], runtimes: ["embedded"], tasks: ["chat"] },
  { providers: ["openai"], runtimes: ["embedded"], tasks: ["speech-synthesis", "realtime"] },
  {
    providers: ["openai"],
    runtimes: ["embedded"],
    tasks: ["speech-synthesis"],
    modelIds: [{ exact: "tts-1" }],
  },
])("rejects audio scopes that cannot describe the static consumer: %j", async (appliesTo) => {
  await expect(generateAudio({ speech: { appliesTo } })).rejects.toThrow(
    "audio profile applicability",
  );
});

it.each([undefined, ["other-route"], ["openclaw:openai-realtime-transcription", "batch"]])(
  "rejects missing or broader transcription routes: %j",
  async (classes) => {
    await expect(
      generateAudio({
        transcription: {
          appliesTo: {
            providers: ["openai"],
            runtimes: ["embedded"],
            tasks: ["transcription"],
            classes,
          },
        },
      }),
    ).rejects.toThrow("audio profile applicability");
  },
);

it.each([0.5, 1.25, 2])("emits speech speed %s within inclusive limits", async (speed) => {
  const outputs = await generateAudio({ speech: { spec: speechSpec({ voice: "jade", speed }) } }, [
    boundedSpeech,
  ]);
  expect(outputs.get("extensions/openai/model-profiles/speech.generated.ts")).toContain(
    `export const OPENAI_SPEECH_DEFAULTS = { voice: "jade", speed: ${speed} } as const;`,
  );
});

it("emits the ElevenLabs voice, speed and format from the registered speech profile", async () => {
  expect(projectedDefaults(await generateModelProfileModules(), elevenLabsSpeech)).toEqual({
    voice: "pMsXgVXv3BLzUgSXRplE",
    speed: 1,
    outputFormat: "mp3",
  });
});

it.each([0.7, 1.2])("accepts ElevenLabs speed %s at the native limit", async (speed) => {
  const outputs = await generateElevenLabsSpeech(speed, "opus");
  expect(projectedDefaults(outputs, elevenLabsSpeech)).toEqual({
    ...synthesis,
    speed,
    outputFormat: "opus",
  });
});

it.each([undefined, 0.69, 1.21])("rejects invalid ElevenLabs speed %s", async (speed) => {
  await expect(generateElevenLabsSpeech(speed, "mp3")).rejects.toThrow(
    "Missing or out-of-range speech speed for elevenlabs",
  );
});

it("requires the voice and speed to originate in the consuming leaf", async () => {
  await expect(
    generateAudio({ speech: { spec: speechSpec({ speed: 1 }) } }, [boundedSpeech]),
  ).rejects.toThrow("Unsupported audio defaults");
  for (const leaf of [synthesis, { speed: 1 }]) {
    await expect(
      generateAudio(
        {
          base: { spec: { ...baseSpec, ...speechSpec({ voice: "jade", speed: 1 }) } },
          speech: { spec: speechSpec(leaf) },
        },
        [boundedSpeech],
      ),
    ).rejects.toThrow("non-leaf origin");
  }
});

it.each([undefined, 0.49, 2.01])("rejects missing or out-of-range speed %s", async (speed) => {
  await expect(
    generateAudio({ speech: { spec: speechSpec({ ...synthesis, speed }) } }, [boundedSpeech]),
  ).rejects.toThrow("Missing or out-of-range speech speed");
});

it.each([0, "1"])("rejects malformed speed %j through the schema", async (speed) => {
  await expect(
    generateAudio({ speech: { spec: speechSpec({ ...synthesis, speed }) } }, [boundedSpeech]),
  ).rejects.toThrow("Invalid Agent Profile v2");
});

it("checks the declared speed range independently of the selected speed", async () => {
  const speech = { spec: speechSpec({ ...synthesis, speed: 1 }) };
  const invalidRanges = [
    [0, 2],
    [2, 1],
    [Number.NaN, 2],
    [0.5, Infinity],
  ] as const;
  for (const speed of invalidRanges) {
    await expect(
      generateAudio({ speech }, [["SPEECH", speechSource, { ...sources[0][2], speed }]]),
    ).rejects.toThrow("Invalid speech speed range");
  }
  const narrow = ["SPEECH", speechSource, { ...sources[0][2], speed: [1.1, 2] }] as const;
  await expect(generateAudio({ speech }, [narrow])).rejects.toThrow("out-of-range speech speed");
});

it("requires exactly the speech class declared by the consumer", async () => {
  const classId = "openclaw:upstream";
  const scoped = ["SPEECH", speechSource, { ...sources[0][2], classId }] as const;
  const appliesTo = { providers: ["openai"], runtimes: ["embedded"], tasks: ["speech-synthesis"] };
  const profile = (classes?: string[]) => ({ speech: { appliesTo: { ...appliesTo, classes } } });
  const outputs = await generateAudio(profile([classId]), [scoped]);
  expect(outputs.get("extensions/openai/model-profiles/speech.generated.ts")).toContain(
    'export const SPEECH_DEFAULTS = { voice: "ember" } as const;',
  );
  for (const classes of [undefined, ["other"], [classId, "other"]]) {
    await expect(generateAudio(profile(classes), [scoped])).rejects.toThrow(
      "audio profile applicability",
    );
  }
  await expect(generateAudio(profile([classId]), [sources[0]])).rejects.toThrow(
    "audio profile applicability",
  );
  const padded = ` ${classId} `;
  const paddedScope = ["SPEECH", speechSource, { ...sources[0][2], classId: padded }] as const;
  await expect(generateAudio(profile([padded]), [paddedScope])).rejects.toThrow();
});

it.each([
  { voice: "ember", speed: 1.2 },
  { voice: "ember", requirements: { route: { protocols: ["openai"] } } },
  {},
])("rejects unconsumed or missing synthesis fields: %j", async (value) => {
  await expect(
    generateAudio({ speech: { spec: { common: { behavior: { synthesis: value } } } } }),
  ).rejects.toThrow("Unsupported audio defaults");
});

it.each([
  endpointing,
  { ...transcription, inputAudio: undefined },
  { ...transcription, mode: "batch" },
  { ...transcription, language: "en" },
  { ...transcription, inputAudio: { encoding: "pcm16", sampleRateHz: 24000, channels: 1 } },
  { ...transcription, inputAudio: { encoding: "g711_ulaw", sampleRateHz: 16000, channels: 1 } },
  { ...transcription, inputAudio: { encoding: "g711_ulaw", sampleRateHz: 8000, channels: 2 } },
  { ...transcription, segmentation: { mode: "manual" } },
  { ...transcription, segmentation: { mode: "server-vad", threshold: 0.5 } },
])("rejects canonical behavior outside the streaming consumer contract: %j", async (value) => {
  await expect(
    generateAudio({ transcription: { spec: { common: { behavior: { transcription: value } } } } }),
  ).rejects.toThrow("Unsupported audio defaults");
});

it.each([
  { ...transcription, inputAudio: { encoding: "g711_ulaw", sampleRateHz: 8000 } },
  { ...transcription, segmentation: { ...transcription.segmentation, threshold: 2 } },
])("uses the real canonical schema for malformed audio: %j", async (value) => {
  await expect(
    generateAudio({ transcription: { spec: { common: { behavior: { transcription: value } } } } }),
  ).rejects.toThrow();
});

it.each(["mode", "inputAudio", "segmentation"])(
  "rejects inherited transcription %s",
  async (field) => {
    const leaf = Object.fromEntries(Object.entries(transcription).filter(([key]) => key !== field));
    await expect(
      generateAudio(
        {
          base: { spec: { ...baseSpec, common: { behavior: { transcription } } } },
          transcription: { spec: { common: { behavior: { transcription: leaf } } } },
        },
        [sources[1]],
      ),
    ).rejects.toThrow("non-leaf origin");
  },
);

it("rejects inherited voice and same-mode segmentation fields", async () => {
  await expect(
    generateAudio(
      {
        base: { spec: { ...baseSpec, common: { behavior: { synthesis } } } },
        speech: { spec: { common: { behavior: { synthesis: {} } } } },
      },
      [sources[0]],
    ),
  ).rejects.toThrow("non-leaf origin");
  const leaf = { ...transcription, segmentation: { mode: "server-vad" } };
  await expect(
    generateAudio(
      {
        base: { spec: { ...baseSpec, common: { behavior: { transcription } } } },
        transcription: { spec: { common: { behavior: { transcription: leaf } } } },
      },
      [sources[1]],
    ),
  ).rejects.toThrow("non-leaf origin");
});

it.each([
  { speech: { extends: "openclaw/missing" } },
  { speech: { extends: undefined } },
  { base: { extends: "openclaw/synthetic-speech" } },
  { base: { appliesTo: { tasks: ["chat"] } } },
  { base: { requiredOwners: [{ namespace: "openclaw.ai", schemaVersion: 1 }] } },
  {
    speech: { spec: { common: { behavior: { synthesis } }, "example.org": { schemaVersion: 1 } } },
  },
  { speech: { spec: { common: { behavior: { synthesis, chat: {} } } } } },
  { manifest: { id: "other" } },
  { manifest: { contracts: undefined } },
  { manifest: { contracts: { speechProviders: ["other"] } } },
  { manifest: { contracts: { speechProviders: "openai" } } },
  { manifest: { contracts: { speechProviders: ["openai"], realtimeVoiceProviders: ["openai"] } } },
])("rejects broken ancestry, owners or discarded behavior: %j", async (overrides) => {
  await expect(generateAudio(overrides)).rejects.toThrow();
});

it("emits only the selected conversation fields for the manifest voice alias", async () => {
  const path = "extensions/studio/model-profiles/talk.generated.ts";
  const voice = await generateStream(talk, { mode: "conversation", voice: "sapphire" });
  expect(voice.get(path)).toContain('export const TALK_DEFAULTS = { voice: "sapphire" } as const;');
  const alternate = await generateStream(talk, { mode: "conversation", voice: "jade" });
  expect(alternate.get(path)).toContain('export const TALK_DEFAULTS = { voice: "jade" } as const;');
  const detection = await generateStream(talk, { mode: "conversation", turnDetection });
  expect(detection.get(path)).toContain(`export const TALK_DEFAULTS = {
  turnDetection: { mode: "server-vad", threshold: 0, prefixPaddingMs: 0, silenceDurationMs: 750 },
} as const;`);
  const both = await generateStream(talk, realtime);
  expect(both.get(path)).toContain(`export const TALK_DEFAULTS = {
  voice: "sapphire",
  turnDetection: { mode: "server-vad", threshold: 0, prefixPaddingMs: 0, silenceDurationMs: 750 },
} as const;`);
});

it("projects only a leaf-owned delegation voice", async () => {
  const settings = { mode: "delegation", voice: "juniper" };
  const outputs = await generateStream(delegation, settings);
  expect(projectedDefaults(outputs, delegation)).toEqual({ voice: "juniper" });
  await expect(generateStream(delegation, { mode: "delegation" })).rejects.toThrow(
    "Missing or invalid delegation voice",
  );
  for (const fields of [
    { mode: "conversation" },
    { turnDetection },
    { inputTranscriptionModel: "transcribe-test" },
  ]) {
    await expect(generateStream(delegation, { ...settings, ...fields })).rejects.toThrow(
      "Unsupported audio defaults",
    );
  }
  for (const leaf of [{ mode: settings.mode }, { voice: settings.voice }]) {
    await expect(generateStream(delegation, leaf, { parent: settings })).rejects.toThrow(
      "non-leaf origin",
    );
  }
});

it.each([
  [24000, 24000],
  [8000, 48000],
  [16000, 32000],
])("projects leaf-owned mono PCM audio at %i/%i Hz", async (inputRate, outputRate) => {
  const defaults = {
    inputAudio: { ...duplexAudio.inputAudio, sampleRateHz: inputRate },
    outputAudio: { ...duplexAudio.outputAudio, sampleRateHz: outputRate },
  };
  const settings = { mode: "conversation", ...defaults };
  const outputs = await generateStream(duplex, settings);
  expect(projectedDefaults(outputs, duplex)).toEqual(defaults);
  await expect(generateStream(talk, settings)).rejects.toThrow("Unsupported audio defaults");
});

it.each(["inputAudio", "outputAudio"] as const)(
  "rejects unsupported duplex %s defaults",
  async (field) => {
    for (const audio of [
      undefined,
      { ...duplexAudio[field], encoding: "g711_ulaw", sampleRateHz: 8000 },
      { ...duplexAudio[field], channels: 2 },
      { ...duplexAudio[field], sampleRateHz: 7999 },
      { ...duplexAudio[field], sampleRateHz: 48001 },
    ]) {
      await expect(generateStream(duplex, { ...duplexAudio, [field]: audio })).rejects.toThrow(
        "Unsupported realtime audio defaults",
      );
    }
    for (const audio of [
      { ...duplexAudio[field], encoding: "pcm_f32le" },
      { ...duplexAudio[field], sampleRateHz: 24000.5 },
      { ...duplexAudio[field], channels: undefined },
    ]) {
      await expect(generateStream(duplex, { ...duplexAudio, [field]: audio })).rejects.toThrow(
        "Invalid Agent Profile v2",
      );
    }
  },
);

it.each(["mode", "inputAudio", "outputAudio"])(
  "requires the complete duplex %s to originate in the leaf",
  async (field) => {
    const leaf = Object.fromEntries(Object.entries(duplexAudio).filter(([key]) => key !== field));
    await expect(generateStream(duplex, leaf, { parent: duplexAudio })).rejects.toThrow(
      "non-leaf origin",
    );
  },
);

it.each([
  { voice: "sapphire" },
  { turnDetection },
  { inputTranscriptionModel: "transcribe-test" },
  { noiseReduction: null },
  { prompt: { text: "Ignored guidance." } },
  { mode: "delegation" },
])("rejects unconsumed duplex conversation fields: %j", async (fields) => {
  await expect(generateStream(duplex, { ...duplexAudio, ...fields })).rejects.toThrow(
    "Unsupported audio defaults",
  );
});

it.each([{ turnDetection: null }, { turnDetection: { mode: "none" } }])(
  "does not encode native no-VAD policy as portable realtime data: %j",
  async (fields) => {
    await expect(generateStream(duplex, { ...duplexAudio, ...fields })).rejects.toThrow(
      "Invalid Agent Profile v2",
    );
  },
);

it.each([
  { audio: "unknown" },
  { inputTranscriptionModel: true },
  { createResponse: true },
  { interruptResponse: true },
])("rejects unsupported duplex association fields: %j", async (fields) => {
  const association = { ...duplex[2] };
  Object.assign(association, fields);
  await expect(
    generateStream(duplex, duplexAudio, { inventory: [[duplex[0], duplex[1], association]] }),
  ).rejects.toThrow("Unsupported realtime audio association");
});

it("emits endpointing alone for a streaming recognizer that owns its input format", async () => {
  const outputs = await generateStream(stt, endpointing);
  expect(outputs.get("extensions/studio/model-profiles/stt.generated.ts")).toContain(
    'export const STT_DEFAULTS = { segmentation: { mode: "endpointing", endpointingMs: 0 } } as const;',
  );
  const delayed = await generateStream(stt, {
    mode: "streaming",
    segmentation: { mode: "endpointing", endpointingMs: 850 },
  });
  expect(delayed.get("extensions/studio/model-profiles/stt.generated.ts")).toContain(
    'export const STT_DEFAULTS = { segmentation: { mode: "endpointing", endpointingMs: 850 } } as const;',
  );
});

it.each([
  { mode: "conversation" },
  { ...realtime, mode: "delegation" },
  { ...realtime, noiseReduction: null },
  { ...realtime, turnDetection: { ...turnDetection, threshold: undefined } },
  { ...realtime, turnDetection: { ...turnDetection, prefixPaddingMs: undefined } },
  { ...realtime, turnDetection: { ...turnDetection, silenceDurationMs: undefined } },
  { ...realtime, turnDetection: { ...turnDetection, createResponse: false } },
  { ...realtime, turnDetection: { ...turnDetection, interruptResponse: true } },
])("rejects partial or unconsumed conversation defaults: %j", async (value) => {
  await expect(generateStream(talk, value)).rejects.toThrow("Unsupported audio defaults");
});

it.each([
  transcription,
  { mode: "streaming" },
  { ...endpointing, mode: "batch" },
  { ...endpointing, inputAudio: transcription.inputAudio },
  { ...endpointing, language: "en" },
  { ...endpointing, segmentation: { mode: "endpointing" } },
])("rejects fields outside the endpointing consumer contract: %j", async (value) => {
  await expect(generateStream(stt, value)).rejects.toThrow("Unsupported audio defaults");
});

it("requires canonical resolved modes and valid numeric bounds", async () => {
  await expect(generateStream(talk, { voice: "sapphire" })).rejects.toThrow(
    "Invalid resolved Agent Profile v2",
  );
  await expect(generateStream(stt, { segmentation: endpointing.segmentation })).rejects.toThrow(
    "Invalid resolved Agent Profile v2",
  );
  await expect(
    generateStream(stt, {
      ...endpointing,
      segmentation: { mode: "endpointing", endpointingMs: -1 },
    }),
  ).rejects.toThrow("Invalid Agent Profile v2");
});

it.each([
  { source: talk, settings: realtime },
  { source: duplex, settings: duplexAudio },
  { source: stt, settings: endpointing },
  { source: inputOnly, settings: streamingInput },
  { source: batch, settings: batchPrompt },
  { source: commit, settings: commitStrategy },
])("checks manifest ownership, route and ancestry for case %#", async ({ source, settings }) => {
  const { provider, task } = source[2];
  const appliesTo = { providers: [provider], runtimes: ["embedded"], tasks: [task] };
  for (const classes of [undefined, ["other"], [source[2].classId, "other"]]) {
    await expect(
      generateStream(source, settings, { profile: { appliesTo: { ...appliesTo, classes } } }),
    ).rejects.toThrow("audio profile applicability");
  }
  await expect(
    generateStream(source, settings, {
      contracts: {
        speechProviders: [provider],
        realtimeVoiceProviders: ["listener"],
        realtimeTranscriptionProviders: ["speaker"],
      },
    }),
  ).rejects.toThrow("audio profile owner");
  await expect(
    generateStream(source, settings, { profile: { extends: undefined } }),
  ).rejects.toThrow("audio profile ancestry");
  await expect(generateStream(source, settings, { inventory: [source, source] })).rejects.toThrow(
    "Duplicate profile",
  );
});

it("refuses inherited conversation and endpointing settings even when modes agree", async () => {
  for (const leaf of [
    { voice: "sapphire", turnDetection },
    { mode: "conversation", turnDetection },
    { ...realtime, turnDetection: { ...turnDetection, threshold: undefined } },
  ]) {
    await expect(generateStream(talk, leaf, { parent: realtime })).rejects.toThrow(
      "non-leaf origin",
    );
  }
  for (const leaf of [
    { segmentation: endpointing.segmentation },
    { mode: "streaming", segmentation: { mode: "endpointing" } },
  ]) {
    await expect(generateStream(stt, leaf, { parent: endpointing })).rejects.toThrow(
      "non-leaf origin",
    );
  }
});

it("projects the inline synthesis prompt only for its declared wire model", async () => {
  const wireModelId = "voice-design";
  const prompt = { text: "  Speak clearly.\nKeep the pause.  " };
  const binding = { ...sources[0][2], wireModelId, voice: false, prompt: true } as const;
  const appliesTo = {
    providers: ["openai"],
    runtimes: ["embedded"],
    tasks: ["speech-synthesis"],
    modelIds: [{ exact: wireModelId }],
  };
  const generate = (modelIds = appliesTo.modelIds, text = prompt.text) =>
    generateAudio(
      { speech: { appliesTo: { ...appliesTo, modelIds }, spec: speechSpec({ prompt: { text } }) } },
      [["OPENAI_SPEECH", speechSource, binding]],
    );
  const outputs = await generate();
  expect(outputs.get(speechSource.replace(".yml", ".generated.ts"))).toContain(
    JSON.stringify(prompt.text),
  );
  await expect(generate([{ exact: "sibling" }])).rejects.toThrow("applicability");
  await expect(generate(appliesTo.modelIds, " ")).rejects.toThrow();
});

it("rejects duplicate profile entries", async () => {
  await expect(generateAudio({}, [sources[0], sources[0]])).rejects.toThrow("Duplicate profile");
});

it("keeps an audio defaults module alongside the packaged chat manifest and private binding", async () => {
  const audioSource = "extensions/openai/model-profiles/defaults.yml";
  const chatSource = "extensions/openai/model-profiles/chat.yml";
  files.set(
    new URL("extensions/openai/package.json", root).href,
    JSON.stringify({ openclaw: { extensions: ["./index.ts"] } }),
  );
  files.set(
    new URL(audioSource, root).href,
    JSON.stringify(
      resource("audio-collision", {
        extends: "openclaw/base",
        appliesTo: { providers: ["openai"], runtimes: ["embedded"], tasks: ["speech-synthesis"] },
        spec: { common: { behavior: { synthesis } } },
      }),
    ),
  );
  files.set(
    new URL(chatSource, root).href,
    JSON.stringify(
      resource("synthetic-chat", {
        extends: "openclaw/base",
        spec: { common: { behavior: { chat: { defaults: { reasoning: { level: "high" } } } } } },
      }),
    ),
  );
  const outputs = await generateAudio(
    {
      manifest: {
        providerCatalogEntry: "./catalog.ts",
        modelCatalog: { providers: { openai: { models: [{ id: "synthetic-chat" }] } } },
      },
    },
    [
      ["OPENAI_SPEECH", audioSource, sources[0][2]],
      ["SYNTHETIC_CHAT", chatSource, { provider: "openai", model: "synthetic-chat" }],
    ],
  );
  const audio = "extensions/openai/model-profiles/defaults.generated.ts";
  const manifest = "extensions/openai/openclaw.plugin.json";
  const table = "src/plugins/provider-manifest-defaults.generated.ts";
  expect([...outputs.keys()].toSorted()).toEqual([
    audio,
    manifest,
    "src/agents/model-profiles/base.generated.ts",
    "src/agents/model-profiles/synthetic-chat.generated.ts",
    table,
  ]);
  expect(outputs.get(audio)).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const OPENAI_SPEECH_DEFAULTS = { voice: "ember" } as const;
`,
  );
  expect(JSON.parse(outputs.get(manifest)!)).toEqual({
    id: "openai",
    providers: ["openai"],
    contracts: { speechProviders: ["openai"], realtimeTranscriptionProviders: ["openai"] },
    providerCatalogEntry: "./catalog.ts",
    modelCatalog: {
      providers: {
        openai: {
          models: [{ id: "synthetic-chat", compat: { defaultThinkingLevel: "high" } }],
        },
      },
    },
  });
  expect(outputs.get(table)).toBe(
    `// Generated by node scripts/generate-model-profile-base.mjs.
export const PROVIDER_MANIFEST_MODEL_DEFAULTS = [
  {
    profileId: "openclaw/synthetic-chat",
    pluginId: "openai",
    providerCatalogEntry: "./catalog.ts",
    packagedProviderCatalogEntry: "./dist/catalog.js",
    provider: "openai",
    model: "synthetic-chat",
    defaultThinkingLevel: "high",
  },
] as const;
`,
  );
});

it("rejects distinct namespaced profiles targeting the same chat module", async () => {
  const entries = ["first", "second"].map((namespace) => {
    const source = `extensions/${namespace}/model-profiles/chat.yml`;
    files.set(
      new URL(source, root).href,
      JSON.stringify(
        resource("chat", {
          metadata: { namespace, name: "chat" },
          extends: "openclaw/base",
          spec: { common: { behavior: { chat: { defaults: { reasoning: { level: "high" } } } } } },
        }),
      ),
    );
    return [namespace.toUpperCase(), source] as const;
  });
  await expect(generateAudio({}, entries)).rejects.toThrow(
    "Duplicate model profile output src/agents/model-profiles/chat.generated.ts from extensions/second/model-profiles/chat.yml",
  );
});

function projectedDefaults(outputs: Map<string, string>, source: ProfileSource): unknown {
  const target = source[1].replace(/\.yml$/u, ".generated.ts");
  const generated = expectDefined(outputs.get(target), target);
  const prefix =
    "// Generated by node scripts/generate-model-profile-base.mjs.\nexport const " +
    source[0] +
    "_DEFAULTS = ";
  const suffix = " as const;\n";
  expect(generated.startsWith(prefix)).toBe(true);
  expect(generated.endsWith(suffix)).toBe(true);
  return JSON5.parse(generated.slice(prefix.length, -suffix.length));
}

it.each([
  [{ language: true }, { language: "en-US" }],
  [{ outputFormats: ["mp3", "wav"] }, { outputFormat: "wav" }],
] as const)("requires the speech leaf to own the selected option %j", async (options, field) => {
  const source = ["SPEECH", speechSource, { ...sources[0][2], ...options }] as const;
  const speech = { spec: speechSpec({ ...synthesis, ...field }) };
  const outputs = await generateAudio({ speech }, [source]);
  expect(projectedDefaults(outputs, source)).toEqual({ voice: "ember", ...field });
  await expect(generateAudio({ speech }, [sources[0]])).rejects.toThrow();
  await expect(generateAudio({}, [source])).rejects.toThrow();
  const base = { spec: { ...baseSpec, ...speechSpec(field) } };
  await expect(generateAudio({ base }, [source])).rejects.toThrow();
});

it("only projects a format without a voice when the provider opts out of a default voice", async () => {
  const formats = { ...sources[0][2], outputFormats: ["mp3", "wav"] } as const;
  const formatOnly = [
    "SPEECH",
    speechSource,
    { ...formats, voice: false },
  ] as const satisfies ProfileSource;
  const speech = { spec: speechSpec({ outputFormat: "wav" }) };
  const outputs = await generateAudio({ speech }, [formatOnly]);
  expect(projectedDefaults(outputs, formatOnly)).toEqual({ outputFormat: "wav" });
  await expect(generateAudio({ speech }, [["SPEECH", speechSource, formats]])).rejects.toThrow(
    "Unsupported audio defaults",
  );
  const withVoice = { spec: speechSpec({ ...synthesis, outputFormat: "wav" }) };
  await expect(generateAudio({ speech: withVoice }, [formatOnly])).rejects.toThrow(
    "Unsupported audio defaults",
  );
  const base = { spec: { ...baseSpec, ...speechSpec({ outputFormat: "mp3" }) } };
  await expect(
    generateAudio({ base, speech: { spec: speechSpec({}) } }, [formatOnly]),
  ).rejects.toThrow("non-leaf origin");
});

it("validates language and provider formats alongside bounded speech speed", async () => {
  const source = [
    "SPEECH",
    speechSource,
    { ...boundedSpeech[2], language: true, outputFormats: ["mp3", "wav"] },
  ] as const satisfies ProfileSource;
  const settings = { ...synthesis, speed: 1.25, language: "fr-FR", outputFormat: "mp3" };
  const generate = (overrides: Record<string, unknown>) =>
    generateAudio({ speech: { spec: speechSpec({ ...settings, ...overrides }) } }, [source]);
  expect(projectedDefaults(await generate({}), source)).toEqual(settings);
  for (const invalid of [
    { language: " " },
    { language: " fr-FR" },
    { outputFormat: "opus" },
    { outputFormat: "wav " },
    { speed: 2.1 },
  ]) {
    await expect(generate(invalid)).rejects.toThrow();
  }
});

it.each([
  [{ inputTranscriptionModel: true }, { inputTranscriptionModel: "transcribe-test" }],
  [{ createResponse: true }, { turnDetection: { ...turnDetection, createResponse: false } }],
  [{ interruptResponse: true }, { turnDetection: { ...turnDetection, interruptResponse: false } }],
] as const)("requires the conversation leaf to own %j", async (options, field) => {
  const source = [talk[0], talk[1], { ...talk[2], ...options }] as const;
  const defaults = { voice: "sapphire", ...field };
  const settings = { mode: "conversation", ...defaults };
  const outputs = await generateStream(source, settings);
  expect(projectedDefaults(outputs, source)).toEqual(defaults);
  await expect(generateStream(talk, settings)).rejects.toThrow();
  await expect(generateStream(source, realtime)).rejects.toThrow();
  await expect(generateStream(source, realtime, { parent: settings })).rejects.toThrow();
});

it("requires a transcription model and complete server VAD when both are selected", async () => {
  const source = [
    talk[0],
    talk[1],
    { ...talk[2], inputTranscriptionModel: true, interruptResponse: true },
  ] as const satisfies ProfileSource;
  const vad = { ...turnDetection, interruptResponse: true };
  const defaults = { voice: "jade", inputTranscriptionModel: "live-test", turnDetection: vad };
  const settings = { mode: "conversation", ...defaults };
  expect(projectedDefaults(await generateStream(source, settings), source)).toEqual(defaults);
  for (const invalid of [
    { inputTranscriptionModel: " " },
    { inputTranscriptionModel: "live-test " },
    { turnDetection: undefined },
    { turnDetection: { ...vad, interruptResponse: false, prefixPaddingMs: undefined } },
    { turnDetection: { ...vad, threshold: 1.1 } },
    { turnDetection: { ...vad, interruptResponse: "false" } },
    { turnDetection: { ...vad, createResponse: false } },
  ]) {
    await expect(generateStream(source, { ...settings, ...invalid })).rejects.toThrow();
  }
});

it("projects only relay audio when the streaming provider owns segmentation", async () => {
  const outputs = await generateStream(inputOnly, streamingInput);
  expect(projectedDefaults(outputs, inputOnly)).toEqual({
    inputAudio: { encoding: "g711_ulaw", sampleRateHz: 8000, channels: 1 },
  });
});

it.each([
  { mode: "streaming" },
  { ...streamingInput, inputAudio: { encoding: "pcm16", sampleRateHz: 24000, channels: 1 } },
  { ...streamingInput, inputAudio: { encoding: "g711_ulaw", sampleRateHz: 16000, channels: 1 } },
  { ...streamingInput, inputAudio: { encoding: "g711_ulaw", sampleRateHz: 8000, channels: 2 } },
  transcription,
  { ...streamingInput, segmentation: endpointing.segmentation },
  { ...streamingInput, language: "en" },
])("rejects unsupported input or unconsumed streaming fields: %j", async (settings) => {
  await expect(generateStream(inputOnly, settings)).rejects.toThrow("Unsupported audio defaults");
});

it("requires streaming mode and the complete input format to originate in the leaf", async () => {
  for (const leaf of [{ mode: "streaming" }, { inputAudio: streamingInput.inputAudio }]) {
    await expect(generateStream(inputOnly, leaf, { parent: streamingInput })).rejects.toThrow(
      "non-leaf origin",
    );
  }
});

it.each([
  'Keep punctuation and quoted words: "exact".',
  "First line.\n\nSecond line:\tkeep \\slashes and café.",
])("projects the complete batch prompt without mode or routing metadata: %j", async (text) => {
  const outputs = await generateStream(
    batch,
    { mode: "batch", prompt: { text } },
    { contracts: { mediaUnderstandingProviders: [batch[2].provider] } },
  );
  expect(projectedDefaults(outputs, batch)).toEqual({ prompt: { text } });
  expect([...outputs.keys()].toSorted()).toEqual([
    "extensions/studio/model-profiles/batch.generated.ts",
    "src/agents/model-profiles/base.generated.ts",
    "src/plugins/provider-manifest-defaults.generated.ts",
  ]);
});

it.each(["server-vad", "manual"])(
  "projects only the streaming commit strategy %s",
  async (mode) => {
    const outputs = await generateStream(
      commit,
      { mode: "streaming", segmentation: { mode } },
      { contracts: { realtimeTranscriptionProviders: [commit[2].provider] } },
    );
    expect(projectedDefaults(outputs, commit)).toEqual({ segmentation: { mode } });
    expect([...outputs.keys()].toSorted()).toEqual([
      "extensions/studio/model-profiles/commit.generated.ts",
      "src/agents/model-profiles/base.generated.ts",
      "src/plugins/provider-manifest-defaults.generated.ts",
    ]);
  },
);

it.each([
  {
    source: batch,
    settings: batchPrompt,
    contract: "realtimeTranscriptionProviders",
  },
  {
    source: commit,
    settings: commitStrategy,
    contract: "mediaUnderstandingProviders",
  },
])(
  "rejects a transcription provider registered only for the wrong contract: %#",
  async (fixture) => {
    await expect(
      generateStream(fixture.source, fixture.settings, {
        contracts: { [fixture.contract]: [fixture.source[2].provider] },
      }),
    ).rejects.toThrow("audio profile owner");
  },
);

it.each([
  { source: batch, settings: batchPrompt },
  { source: commit, settings: commitStrategy },
])("omits an unassociated transcription profile file: %#", async ({ source, settings }) => {
  const outputs = await generateStream(source, settings, { inventory: [] });
  expect([...outputs.keys()].toSorted()).toEqual([
    "src/agents/model-profiles/base.generated.ts",
    "src/plugins/provider-manifest-defaults.generated.ts",
  ]);
});

it.each([
  { mode: "batch" },
  { prompt: batchPrompt.prompt },
  { ...batchPrompt, mode: "streaming" },
  { ...batchPrompt, prompt: null },
  { ...batchPrompt, prompt: { text: "" } },
  { ...batchPrompt, prompt: { text: "Words", file: { path: "prompt.md" } } },
  { ...batchPrompt, language: "en" },
  { ...batchPrompt, inputAudio: transcription.inputAudio },
  { ...batchPrompt, segmentation: { mode: "manual" } },
  { ...batchPrompt, requirements: { route: { protocols: ["openai"] } } },
])("rejects incomplete or unconsumed batch transcription fields: %j", async (settings) => {
  await expect(generateStream(batch, settings)).rejects.toThrow();
});

it("rejects a file-backed batch prompt even when the file exists", async () => {
  files.set(
    new URL("extensions/studio/model-profiles/prompts/transcription.md", root).href,
    "Transcribe this recording.",
  );
  await expect(
    generateStream(batch, {
      mode: "batch",
      prompt: { file: { path: "prompts/transcription.md" } },
    }),
  ).rejects.toThrow("Unsupported audio defaults");
});

it.each([
  { mode: "streaming" },
  { segmentation: commitStrategy.segmentation },
  { ...commitStrategy, mode: "batch" },
  { mode: "streaming", segmentation: { mode: "endpointing", endpointingMs: 0 } },
  { mode: "streaming", segmentation: null },
  { mode: "streaming", segmentation: { mode: "server-vad", threshold: 0 } },
  { mode: "streaming", segmentation: { mode: "server-vad", prefixPaddingMs: 0 } },
  { mode: "streaming", segmentation: { mode: "server-vad", silenceDurationMs: 0 } },
  { mode: "streaming", segmentation: { mode: "manual", endpointingMs: 0 } },
  { ...commitStrategy, inputAudio: transcription.inputAudio },
  { ...commitStrategy, language: "en" },
  { ...commitStrategy, prompt: { text: "Unconsumed" } },
])("rejects fields outside the streaming commit-strategy contract: %j", async (settings) => {
  await expect(generateStream(commit, settings)).rejects.toThrow();
});

it.each([
  { source: stt, settings: endpointing },
  { source: commit, settings: commitStrategy },
])(
  "requires opted-in streaming audio to match the relay and originate in the leaf: %#",
  async ({ source, settings }) => {
    const inventory = [
      [source[0], source[1], { ...source[2], inputAudio: true }],
    ] as const satisfies readonly ProfileSource[];
    const { inputAudio } = transcription;
    const complete = { ...settings, inputAudio };
    expect(
      projectedDefaults(await generateStream(source, complete, { inventory }), source),
    ).toEqual({
      inputAudio,
      segmentation: settings.segmentation,
    });
    await expect(generateStream(source, complete)).rejects.toThrow("Unsupported audio defaults");
    await expect(generateStream(source, settings, { inventory })).rejects.toThrow(
      "Unsupported audio defaults",
    );
    await expect(generateStream(source, settings, { inventory, parent: complete })).rejects.toThrow(
      "non-leaf origin",
    );
    for (const invalid of [{ encoding: "pcm16" }, { sampleRateHz: 16000 }, { channels: 2 }]) {
      await expect(
        generateStream(
          source,
          {
            ...settings,
            inputAudio: { ...inputAudio, ...invalid },
          },
          { inventory },
        ),
      ).rejects.toThrow();
    }
  },
);

it.each([
  { source: batch, settings: batchPrompt, metadata: { inputAudio: true } },
  { source: inputOnly, settings: streamingInput, metadata: { inputAudio: true } },
  { source: commit, settings: commitStrategy, metadata: { inputAudio: false } },
  { source: stt, settings: endpointing, metadata: { inputAudio: "true" } },
  { source: batch, settings: batchPrompt, metadata: { segmentation: "commit-strategy" } },
  { source: batch, settings: batchPrompt, metadata: { mode: "streaming" } },
  { source: batch, settings: batchPrompt, metadata: { mode: "unknown" } },
  { source: batch, settings: batchPrompt, metadata: { classId: undefined } },
  { source: commit, settings: commitStrategy, metadata: { mode: "batch" } },
  { source: commit, settings: commitStrategy, metadata: { segmentation: "unknown" } },
  { source: commit, settings: commitStrategy, metadata: { classId: "" } },
])("rejects conflicting or incomplete transcription association metadata: %#", async (fixture) => {
  const { source, settings, metadata } = fixture;
  const association = { ...source[2] };
  Object.assign(association, metadata);
  const inventory = [[source[0], source[1], association]] as const;
  await expect(generateStream(source, settings, { inventory })).rejects.toThrow();
});

it("requires batch mode and the complete atomic prompt to originate in the leaf", async () => {
  for (const leaf of [{ mode: "batch" }, { prompt: batchPrompt.prompt }]) {
    await expect(generateStream(batch, leaf, { parent: batchPrompt })).rejects.toThrow(
      "non-leaf origin",
    );
  }
  const prompt = { text: "Leaf replacement.\nKeep every word." };
  const outputs = await generateStream(
    batch,
    { mode: "batch", prompt },
    { parent: { mode: "batch", prompt: { file: { path: "parent-only.md" } } } },
  );
  expect(projectedDefaults(outputs, batch)).toEqual({ prompt });
});

it("requires streaming mode and segmentation mode to originate in the leaf", async () => {
  for (const leaf of [
    { mode: "streaming" },
    { segmentation: commitStrategy.segmentation },
    { mode: "streaming", segmentation: {} },
  ]) {
    await expect(generateStream(commit, leaf, { parent: commitStrategy })).rejects.toThrow(
      "non-leaf origin",
    );
  }
  const outputs = await generateStream(commit, commitStrategy, { parent: commitStrategy });
  expect(projectedDefaults(outputs, commit)).toEqual({
    segmentation: { mode: "server-vad" },
  });
});
