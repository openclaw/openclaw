import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-send-result";
import { createLazyRuntimeMethod, createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  appendReplyMediaFailures,
  resolveAskUserQuestionOptionIndices,
  type ReplyMediaFailure,
} from "openclaw/plugin-sdk/reply-payload";
import {
  DISCORD_COMPONENT_ATTACHMENT_PREFIX,
  readDiscordComponentSpec,
  type DiscordComponentBlock,
  type DiscordComponentMessageSpec,
} from "./components.js";

type OutboundPayload = Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0]["payload"];

const DISCORD_MESSAGE_COMPONENT_LIMIT = 40;
const DISCORD_TEXT_DISPLAY_LIMIT = 2000;
const DISCORD_CONTEXT_PREFIX_LENGTH = Array.from("-# ").length;

export const DISCORD_PRESENTATION_CAPABILITIES = {
  supported: true,
  buttons: true,
  selects: true,
  context: true,
  divider: true,
  charts: false,
  titleLinks: true,
  limits: {
    actions: {
      maxActions: 25,
      maxActionsPerRow: 5,
      maxRows: 5,
      maxLabelLength: 80,
      supportsDisabled: true,
    },
    selects: {
      maxOptions: 25,
      maxLabelLength: 100,
      maxValueBytes: 100,
    },
    text: {
      maxLength: DISCORD_TEXT_DISPLAY_LIMIT - DISCORD_CONTEXT_PREFIX_LENGTH,
      encoding: "characters",
      markdownDialect: "discord-markdown",
    },
  },
} satisfies NonNullable<ChannelOutboundAdapter["presentationCapabilities"]>;

export const sendDiscordComponentMessageLazy = createLazyRuntimeMethod(
  createLazyRuntimeModule(() => import("./send.components.js")),
  (runtime) => runtime.sendDiscordComponentMessage,
);

const loadDiscordSharedInteractive = createLazyRuntimeModule(
  () => import("./shared-interactive.js"),
);

function addPayloadTextFallback(
  spec: DiscordComponentMessageSpec,
  payload: Pick<OutboundPayload, "text">,
): DiscordComponentMessageSpec {
  return spec.text
    ? spec
    : {
        ...spec,
        text: payload.text?.trim() ? payload.text : undefined,
      };
}

export function isDiscordComponentSpecWithinMessageLimit(params: {
  spec: DiscordComponentMessageSpec;
  fallbackText?: string;
  includesMedia?: boolean;
}): boolean {
  const spec = addPayloadTextFallback(params.spec, { text: params.fallbackText });
  if (spec.text && Array.from(spec.text).length > DISCORD_TEXT_DISPLAY_LIMIT) {
    return false;
  }
  const includesMedia = params.includesMedia === true;
  const blocks = spec.blocks ?? [];
  let count = 1 + (spec.text ? 1 : 0);
  for (const block of blocks) {
    if (block.type === "section") {
      const textCount = block.texts?.length ? block.texts.length : block.text ? 1 : 0;
      count += 1 + textCount + (block.accessory ? 1 : 0);
    } else if (block.type === "actions") {
      count += 1 + (block.buttons?.length ?? (block.select ? 1 : 0));
    } else {
      count += 1;
    }
  }

  if (spec.modal) {
    const lastBlock = blocks.at(-1);
    const triggerFitsLastRow =
      lastBlock?.type === "actions" && !lastBlock.select && (lastBlock.buttons?.length ?? 0) < 5;
    count += triggerFitsLastRow ? 1 : 2;
  }

  const hasFileBlock = blocks.some((block) => block.type === "file");
  if (includesMedia && !hasFileBlock) {
    count += 1;
  }
  return count <= DISCORD_MESSAGE_COMPONENT_LIMIT;
}

export async function buildDiscordPresentationPayload(params: {
  payload: Parameters<NonNullable<ChannelOutboundAdapter["renderPresentation"]>>[0]["payload"];
  presentation: Parameters<
    NonNullable<ChannelOutboundAdapter["renderPresentation"]>
  >[0]["presentation"];
}): Promise<typeof params.payload | null> {
  const componentSpec = (await loadDiscordSharedInteractive()).buildDiscordPresentationComponents(
    params.presentation,
    { questionOptionIndices: resolveAskUserQuestionOptionIndices(params.payload) },
  );
  if (!componentSpec) {
    return null;
  }
  const includesMedia = Boolean(
    params.payload.mediaUrl || params.payload.mediaUrls?.some((mediaUrl) => mediaUrl),
  );
  // Discord counts the container and every nested child toward the 40-component
  // envelope. Let core use normal text chunking rather than submit an invalid V2 tree.
  if (
    !isDiscordComponentSpecWithinMessageLimit({
      spec: componentSpec,
      fallbackText: params.payload.text,
      includesMedia,
    })
  ) {
    return null;
  }
  return {
    ...params.payload,
    channelData: {
      ...params.payload.channelData,
      discord: {
        ...(params.payload.channelData?.discord as Record<string, unknown> | undefined),
        presentationComponents: componentSpec,
      },
    },
  };
}

export async function resolveDiscordComponentSpec(
  payload: OutboundPayload,
  mediaFailures?: readonly ReplyMediaFailure[],
): Promise<DiscordComponentMessageSpec | undefined> {
  const discordData = payload.channelData?.discord as
    | { components?: unknown; presentationComponents?: DiscordComponentMessageSpec }
    | undefined;
  const rawComponentSpec =
    discordData?.presentationComponents ??
    (discordData?.components &&
    typeof discordData.components === "object" &&
    !Array.isArray(discordData.components)
      ? readDiscordComponentSpec(discordData.components)
      : null);
  const spec =
    rawComponentSpec ??
    (payload.interactive
      ? (await loadDiscordSharedInteractive()).buildDiscordInteractiveComponents(
          payload.interactive,
        )
      : undefined);
  if (!spec) {
    return undefined;
  }
  if (!mediaFailures?.length) {
    return addPayloadTextFallback(spec, payload);
  }
  return {
    ...spec,
    text: spec.text ? appendReplyMediaFailures(spec.text, mediaFailures) : payload.text,
    blocks: spec.blocks?.flatMap<DiscordComponentBlock>((block) => {
      if (block.type === "file") {
        return [];
      }
      if (block.type === "media-gallery") {
        const items = block.items.filter(
          ({ url }) => !url.startsWith(DISCORD_COMPONENT_ATTACHMENT_PREFIX),
        );
        return items.length ? [{ ...block, items }] : [];
      }
      if (
        block.type === "section" &&
        block.accessory?.type === "thumbnail" &&
        block.accessory.url.startsWith(DISCORD_COMPONENT_ATTACHMENT_PREFIX)
      ) {
        return (block.texts?.length ? block.texts : block.text ? [block.text] : []).map((text) => ({
          type: "text",
          text,
        }));
      }
      return [block];
    }),
  };
}
