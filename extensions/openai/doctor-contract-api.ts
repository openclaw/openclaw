import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { splitTrailingAuthProfile } from "openclaw/plugin-sdk/model-ref-parse";
import { isOpenAIApiBaseUrl, resolveConfiguredOpenAIImageBaseUrl } from "./base-url.js";
import { OPENAI_DEFAULT_IMAGE_MODEL } from "./default-models.js";
import { migrateOpenAISpeech } from "./doctor-speech.js";

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
  const image = migrateOpenAIImage(cfg);
  const speech = migrateOpenAISpeech(image.config);
  const warnings =
    speech.warnings ??
    (speech.changes.length
      ? [
          `OpenAI speech migration preview. Doctor applies these changes automatically during update repairs or with openclaw doctor --fix if the required audio encoders are available.\n${speech.changes.join("\n")}`,
        ]
      : []);
  return { ...image, ...(warnings?.length ? { warnings } : {}) };
}

function migrateOpenAIImage(cfg: OpenClawConfig) {
  const media = cfg.agents?.defaults?.mediaModels;
  const image = media?.image;
  const changes: string[] = [];
  if (!image) {
    return { config: cfg, changes };
  }
  const replace = (ref: string) => {
    const { model, profile } = splitTrailingAuthProfile(ref.trim());
    const id = model.replace(/^openai\//u, "");
    if (
      (id !== "gpt-image-1" && id !== "gpt-image-1-mini") ||
      !isOpenAIApiBaseUrl(resolveConfiguredOpenAIImageBaseUrl(cfg, id)) ||
      !isOpenAIApiBaseUrl(resolveConfiguredOpenAIImageBaseUrl(cfg, OPENAI_DEFAULT_IMAGE_MODEL))
    ) {
      return ref;
    }
    const target = `openai/${OPENAI_DEFAULT_IMAGE_MODEL}`;
    changes.push(
      `Replaced retired image model ${id} with ${target} in agents.defaults.mediaModels.image.`,
    );
    return profile ? `${target}@${profile}` : target;
  };
  const updated =
    typeof image === "string"
      ? replace(image)
      : {
          ...image,
          ...(image.primary && { primary: replace(image.primary) }),
          ...(image.fallbacks && { fallbacks: image.fallbacks.map(replace) }),
        };
  return {
    config: changes.length
      ? {
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: { ...cfg.agents?.defaults, mediaModels: { ...media, image: updated } },
          },
        }
      : cfg,
    changes,
  };
}
