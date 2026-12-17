import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { splitTrailingAuthProfile } from "openclaw/plugin-sdk/model-ref-parse";
import { OPENAI_DEFAULT_IMAGE_MODEL } from "./default-models.js";
import {
  isPublicOpenAIImageBaseUrl,
  resolveConfiguredOpenAIImageBaseUrl,
} from "./image-generation-route.js";

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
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
      !isPublicOpenAIImageBaseUrl(resolveConfiguredOpenAIImageBaseUrl(cfg, id)) ||
      !isPublicOpenAIImageBaseUrl(
        resolveConfiguredOpenAIImageBaseUrl(cfg, OPENAI_DEFAULT_IMAGE_MODEL),
      )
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
