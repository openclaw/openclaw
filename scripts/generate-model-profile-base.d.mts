type Reasoning = NonNullable<
  NonNullable<import("agentprofiles").AgentProfileV2Chat["defaults"]>["reasoning"]
>;

export type ProfileSource = readonly [
  exportStem: string,
  source: string,
  binding?:
    | { selector: { classId: string } }
    | {
        selector: { canonicalModelId: string };
        route: { provider: string | readonly string[]; wireModelId: string };
      }
    | { provider: string; model: string | readonly string[]; scope?: "catalog" }
    | {
        provider: string;
        classId?: string;
        runtime?: "muse";
        canonicalModelId?: string | readonly string[];
        defaultThinkingLevels: readonly NonNullable<Reasoning["level"]>[];
      }
    | {
        provider: string | readonly string[];
        canonicalModelId: string | readonly string[];
        defaultThinkingLevels: readonly NonNullable<Reasoning["level"]>[];
        fallback: "defaultThinkingLevel";
        classId?: never;
      }
    | {
        provider: string;
        classId: string;
        fallback: "cacheRetention" | "defaultThinkingLevel";
      }
    | {
        consumer: "anthropic-claude-bootstrap" | "mantle-claude-transport";
      }
    | {
        provider: string;
        task: "speech-synthesis";
        voice?: false;
        wireModelId?: string;
        prompt?: true;
        classId?: string;
        speed?: readonly [number, number];
        language?: true;
        outputFormats?: readonly NonNullable<
          import("agentprofiles").AgentProfileV2Synthesis["outputFormat"]
        >[];
        target?: "host";
      }
    | {
        provider: string;
        task: "transcription";
        classId: string;
        mode?: never;
        segmentation?: "endpointing" | "commit-strategy" | "provider";
        inputAudio?: true;
      }
    | {
        provider: string;
        task: "transcription";
        classId: string;
        mode: "batch";
        segmentation?: never;
      }
    | {
        provider: string;
        task: "realtime";
        classId: string;
        mode: "delegation";
      }
    | {
        provider: string;
        task: "realtime";
        classId: string;
        mode: "conversation";
        audio?: "pcm16-mono";
        inputTranscriptionModel?: true;
        createResponse?: true;
        interruptResponse?: true;
      },
];

type OpenAIProfileRoute = Readonly<{
  profileName: `openai-gpt-${string}`;
  parentProfileId: `openclaw/${string}`;
  classId: `openclaw:${string}`;
}>;

type AnthropicOpusProfileRoutes =
  typeof import("../extensions/anthropic/model-profile-routes.ts").ANTHROPIC_OPUS_PROFILE_ROUTES;

type NamedHostProfileSource = Readonly<{
  profileFile: `extensions/${string}/model-profiles/${string}.yml`;
  profileName: string;
}>;

type NamedHostProfileBinding = Readonly<{
  canonicalModelId: string;
  defaultThinkingLevels: readonly NonNullable<Reasoning["level"]>[];
}>;

type NamedCatalogProfileSource = Readonly<{
  profileFile: `extensions/${string}/model-profiles/${string}.yml`;
  pluginId: string;
  outputBasename?: never;
}>;

export type ProfileRegistration =
  | ProfileSource
  | readonly [
      exportStem: string,
      source: NamedCatalogProfileSource & Readonly<{ profileName?: string }>,
      binding: Readonly<{ provider: string; model: string; scope: "catalog" }>,
    ]
  | readonly [
      exportStem: string,
      source: NamedCatalogProfileSource & Readonly<{ profileName: string }>,
      binding: Readonly<{
        provider: string;
        model: readonly [string, ...string[]];
        scope: "catalog";
      }>,
    ]
  | readonly [
      exportStem: string,
      source: NamedHostProfileSource & Readonly<{ outputBasename?: never }>,
      binding: NamedHostProfileBinding & Readonly<{ provider: string; fallback?: never }>,
    ]
  | readonly [
      exportStem: string,
      source: NamedHostProfileSource & Readonly<{ outputBasename: string }>,
      binding: NamedHostProfileBinding &
        Readonly<{
          provider: string | readonly [string, ...string[]];
          fallback: "defaultThinkingLevel";
        }>,
    ]
  | readonly [
      exportStem: "ANTHROPIC_SONNET_55" | "ANTHROPIC_OPUS_SONNET_5" | "ANTHROPIC_MYTHOS_5",
      source: Readonly<{ reasoningProfile: "anthropic-claude-5" }>,
      binding?: never,
    ]
  | readonly [
      exportStem: "ANTHROPIC_OPUS_56" | "ANTHROPIC_OPUS_5",
      source: AnthropicOpusProfileRoutes[keyof AnthropicOpusProfileRoutes] & {
        wireModelIds?: never;
      },
      binding?: never,
    ]
  | readonly [
      exportStem: string,
      source: OpenAIProfileRoute & { wireModelIds?: never },
      binding?: never,
    ]
  | readonly [
      exportStem: "OPENAI_GPT6_ASTRA",
      source: OpenAIProfileRoute & { readonly wireModelIds?: readonly string[] },
      binding?: never,
    ];

export function generateModelProfileModules(
  sources?: readonly ProfileRegistration[],
  options?: { compileHostRegistry?: boolean },
): Promise<Map<string, string>>;
