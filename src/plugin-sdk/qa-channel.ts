import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import {
  createLazyFacadeObjectValue,
  loadBundledPluginPublicSurfaceModuleSyncCore,
} from "./facade-loader.js";
import type {
  QaBusAttachment,
  QaBusInboundMessageInput,
  QaBusMessage,
  QaBusPollResult,
  QaBusSearchMessagesInput,
  QaBusStateSnapshot,
  QaBusThread,
  QaBusToolCall,
  QaTargetParts,
} from "./qa-channel-protocol.js";

export type * from "./qa-channel-protocol.js";

type FacadeModule = {
  buildQaTarget: (params: QaTargetParts & { threadId?: string | null }) => string;
  formatQaTarget: (params: QaTargetParts & { threadId?: string | null }) => string;
  createQaBusThread: (params: {
    baseUrl: string;
    accountId: string;
    conversationId: string;
    title: string;
    createdBy?: string;
  }) => Promise<{ thread: QaBusThread }>;
  deleteQaBusMessage: (params: {
    baseUrl: string;
    accountId: string;
    messageId: string;
  }) => Promise<{ message: QaBusMessage }>;
  editQaBusMessage: (params: {
    baseUrl: string;
    accountId: string;
    messageId: string;
    text: string;
  }) => Promise<{ message: QaBusMessage }>;
  getQaBusState: (baseUrl: string) => Promise<QaBusStateSnapshot>;
  injectQaBusInboundMessage: (params: {
    baseUrl: string;
    input: QaBusInboundMessageInput;
  }) => Promise<{ message: QaBusMessage }>;
  normalizeQaTarget: (raw: string) => string | undefined;
  parseQaTarget: (raw: string) => QaTargetParts;
  pollQaBus: (params: {
    baseUrl: string;
    accountId: string;
    cursor: number;
    completedEventCursors?: number[];
    adoptedEventCursors?: number[];
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<QaBusPollResult>;
  qaChannelPlugin: ChannelPlugin;
  reactToQaBusMessage: (params: {
    baseUrl: string;
    accountId: string;
    messageId: string;
    emoji: string;
    senderId?: string;
  }) => Promise<{ message: QaBusMessage }>;
  readQaBusMessage: (params: {
    baseUrl: string;
    accountId: string;
    messageId: string;
  }) => Promise<{ message: QaBusMessage }>;
  searchQaBusMessages: (params: {
    baseUrl: string;
    input: QaBusSearchMessagesInput;
  }) => Promise<{ messages: QaBusMessage[] }>;
  sendQaBusMessage: (params: {
    baseUrl: string;
    accountId: string;
    to: string;
    text: string;
    senderId?: string;
    senderName?: string;
    threadId?: string;
    replyToId?: string;
    attachments?: QaBusAttachment[];
    toolCalls?: QaBusToolCall[];
  }) => Promise<{ message: QaBusMessage }>;
  setQaChannelRuntime: (runtime: unknown) => void;
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSyncCore<FacadeModule>({
    dirName: "qa-channel",
    artifactBasename: "api.js",
  });
}

export const buildQaTarget: FacadeModule["buildQaTarget"] = (...args) =>
  loadFacadeModule().buildQaTarget(...args);

export const formatQaTarget: FacadeModule["buildQaTarget"] = (...args) =>
  loadFacadeModule().buildQaTarget(...args);

export const createQaBusThread: FacadeModule["createQaBusThread"] = (...args) =>
  loadFacadeModule().createQaBusThread(...args);

export const deleteQaBusMessage: FacadeModule["deleteQaBusMessage"] = (...args) =>
  loadFacadeModule().deleteQaBusMessage(...args);

export const editQaBusMessage: FacadeModule["editQaBusMessage"] = (...args) =>
  loadFacadeModule().editQaBusMessage(...args);

export const getQaBusState: FacadeModule["getQaBusState"] = (...args) =>
  loadFacadeModule().getQaBusState(...args);

export const injectQaBusInboundMessage: FacadeModule["injectQaBusInboundMessage"] = (...args) =>
  loadFacadeModule().injectQaBusInboundMessage(...args);

export const normalizeQaTarget: FacadeModule["normalizeQaTarget"] = (...args) =>
  loadFacadeModule().normalizeQaTarget(...args);

export const parseQaTarget: FacadeModule["parseQaTarget"] = (...args) =>
  loadFacadeModule().parseQaTarget(...args);

export const pollQaBus: FacadeModule["pollQaBus"] = (...args) =>
  loadFacadeModule().pollQaBus(...args);

export const qaChannelPlugin: FacadeModule["qaChannelPlugin"] = createLazyFacadeObjectValue(
  () => loadFacadeModule().qaChannelPlugin,
);

export const reactToQaBusMessage: FacadeModule["reactToQaBusMessage"] = (...args) =>
  loadFacadeModule().reactToQaBusMessage(...args);

export const readQaBusMessage: FacadeModule["readQaBusMessage"] = (...args) =>
  loadFacadeModule().readQaBusMessage(...args);

export const searchQaBusMessages: FacadeModule["searchQaBusMessages"] = (...args) =>
  loadFacadeModule().searchQaBusMessages(...args);

export const sendQaBusMessage: FacadeModule["sendQaBusMessage"] = (...args) =>
  loadFacadeModule().sendQaBusMessage(...args);

export const setQaChannelRuntime: FacadeModule["setQaChannelRuntime"] = (...args) =>
  loadFacadeModule().setQaChannelRuntime(...args);
