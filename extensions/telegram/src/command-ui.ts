import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { fitsTelegramCallbackData } from "./approval-callback-data.js";
import { isTelegramInlineButtonsAvailableInChat } from "./inline-buttons.js";
import {
  buildBrowseProvidersButton,
  buildModelsKeyboard,
  buildPaginationRow,
  buildProviderKeyboard,
  type ProviderInfo,
  type ModelsKeyboardParams,
} from "./model-buttons.js";
import { buildTelegramNativeCommandCallbackData } from "./native-command-callback-data.js";

function withTelegramButtons(
  buttons: ReturnType<typeof buildModelsKeyboard>,
): ReplyPayload["channelData"] {
  return { telegram: { buttons } };
}

type TelegramListChat = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  isGroup: boolean;
};

export function buildCommandsPaginationKeyboard(
  currentPage: number,
  totalPages: number,
  agentId?: string,
  list: "commands" | "skills" = "commands",
): Array<Array<{ text: string; callback_data: string }>> {
  return [
    buildPaginationRow(currentPage, totalPages, (page) => {
      const data = `${list}_page_${page ?? "noop"}`;
      const withAgent = `${data}:${agentId}`;
      return agentId && fitsTelegramCallbackData(withAgent) ? withAgent : data;
    }),
  ];
}

export function buildTelegramCommandsListChannelData(
  params: TelegramListChat & {
    currentPage: number;
    totalPages: number;
    agentId?: string;
  },
): ReplyPayload["channelData"] | null {
  if (params.totalPages <= 1 || !isTelegramInlineButtonsAvailableInChat(params)) {
    return null;
  }
  return withTelegramButtons(
    buildCommandsPaginationKeyboard(params.currentPage, params.totalPages, params.agentId),
  );
}

type TelegramSkillsListParams = {
  skills: ReadonlyArray<{ name: string; label: string }>;
  currentPage: number;
  totalPages: number;
  agentId?: string;
};

export function buildSkillsKeyboard(params: TelegramSkillsListParams) {
  const buttons = params.skills
    .map(({ name, label }) => ({
      text: label,
      callback_data: buildTelegramNativeCommandCallbackData(`/skill ${name}`),
    }))
    .filter(({ callback_data }) => fitsTelegramCallbackData(callback_data));
  const rows: Array<typeof buttons> = [];
  for (let index = 0; index < buttons.length; index += 2) {
    rows.push(buttons.slice(index, index + 2));
  }
  if (params.totalPages > 1) {
    rows.push(
      ...buildCommandsPaginationKeyboard(
        params.currentPage,
        params.totalPages,
        params.agentId,
        "skills",
      ),
    );
  }
  return rows;
}

export function buildTelegramSkillsListChannelData(
  params: TelegramListChat & TelegramSkillsListParams,
): ReplyPayload["channelData"] | null {
  if (!isTelegramInlineButtonsAvailableInChat(params)) {
    return null;
  }
  const buttons = buildSkillsKeyboard(params);
  return buttons.length > 0 ? withTelegramButtons(buttons) : null;
}

export function buildTelegramModelsProviderChannelData(params: {
  providers: ProviderInfo[];
}): ReplyPayload["channelData"] | null {
  if (params.providers.length === 0) {
    return null;
  }
  return withTelegramButtons(buildProviderKeyboard(params.providers));
}

export function buildTelegramModelsAddProviderChannelData(params: {
  providers: Array<{ id: string }>;
}): ReplyPayload["channelData"] | null {
  if (params.providers.length === 0) {
    return null;
  }
  const buttons = params.providers.map((provider) => [
    {
      text: provider.id,
      callback_data: buildTelegramNativeCommandCallbackData(`/models add ${provider.id}`),
    },
  ]);
  return withTelegramButtons(buttons);
}

export function buildTelegramModelsListChannelData(
  params: ModelsKeyboardParams,
): ReplyPayload["channelData"] | null {
  return withTelegramButtons(buildModelsKeyboard(params));
}

export function buildTelegramModelBrowseChannelData(): ReplyPayload["channelData"] {
  return withTelegramButtons(buildBrowseProvidersButton());
}
