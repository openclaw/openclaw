import type {
  AutocompleteItem,
  AutocompleteProvider,
  Component,
  EditorComponent,
  EditorTheme,
  KeyId,
  OverlayHandle,
  OverlayOptions,
  TUI,
} from "@earendil-works/pi-tui";
import type { ImageContent, Model, TextContent } from "openclaw/plugin-sdk/llm";
import type { Static, TSchema } from "typebox";
import type { Theme } from "../../modes/interactive/theme/theme.js";
import type {
  AfterToolCallResult,
  AgentEvent,
  AgentMessage,
  AgentTool,
  AgentToolResult,
  AgentToolUpdateCallback,
  ThinkingLevel,
} from "../../runtime/index.js";
import type { BashResult } from "../bash-executor.js";
import type { CompactionResult } from "../compaction/compaction.js";
import type { EventBus } from "../event-bus.js";
import type { ExecOptions, ExecResult } from "../exec.js";
import type { ReadonlyFooterDataProvider } from "../footer-data-provider.js";
import type { KeybindingsManager } from "../keybindings.js";
import type { CustomMessage } from "../messages.js";
import type { ModelRegistry } from "../model-registry.js";
import type { ProviderConfig } from "../provider-config.js";
import type {
  BranchSummaryEntry,
  ReadonlySessionManager,
  SessionEntry,
  SessionManager,
} from "../session-manager.js";
import type { SlashCommandInfo } from "../slash-commands.js";
import type { SourceInfo } from "../source-info.js";
import type { BuildSystemPromptOptions } from "../system-prompt-metadata.js";
import type { BashOperations } from "../tools/bash-operations.js";
import type {
  BashToolDetails,
  BashToolInput,
  EditToolDetails,
  EditToolInput,
  FindToolDetails,
  FindToolInput,
  GrepToolDetails,
  GrepToolInput,
  LsToolDetails,
  LsToolInput,
  ReadToolDetails,
  ReadToolInput,
  WriteToolInput,
} from "../tools/tool-contracts.js";
import type { SessionBeforeCompactEvent, SessionCompactEvent } from "./compaction-events.types.js";

export type { ProviderConfig, OAuthLoginCallbacks } from "../provider-config.js";
export type {
  OAuthAuthInfo,
  OAuthCredentials,
  OAuthPrompt,
  OAuthSelectOption,
  OAuthSelectPrompt,
} from "../../../llm/utils/oauth/types.js";

interface ExtensionUIDialogOptions {
  signal?: AbortSignal;
  timeout?: number;
}

interface ExtensionWidgetOptions {
  placement?: "aboveEditor" | "belowEditor";
}

interface WorkingIndicatorOptions {
  frames?: string[];
  intervalMs?: number;
}

type EditorFactory = (
  tui: TUI,
  theme: EditorTheme,
  keybindings: KeybindingsManager,
) => EditorComponent;

export interface ExtensionUIContext {
  select(
    title: string,
    options: string[],
    opts?: ExtensionUIDialogOptions,
  ): Promise<string | undefined>;

  confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;

  input(
    title: string,
    placeholder?: string,
    opts?: ExtensionUIDialogOptions,
  ): Promise<string | undefined>;

  notify(message: string, type?: "info" | "warning" | "error"): void;

  onTerminalInput(
    handler: (data: string) => { consume?: boolean; data?: string } | undefined,
  ): () => void;

  setStatus(key: string, text: string | undefined): void;

  setWorkingMessage(message?: string): void;

  setWorkingVisible(visible: boolean): void;

  setWorkingIndicator(options?: WorkingIndicatorOptions): void;

  setHiddenThinkingLabel(label?: string): void;

  setWidget(key: string, content: string[] | undefined, options?: ExtensionWidgetOptions): void;
  setWidget(
    key: string,
    content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined,
    options?: ExtensionWidgetOptions,
  ): void;

  setFooter(
    factory:
      | ((
          tui: TUI,
          theme: Theme,
          footerData: ReadonlyFooterDataProvider,
        ) => Component & { dispose?(): void })
      | undefined,
  ): void;

  setHeader(
    factory: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined,
  ): void;

  setTitle(title: string): void;

  custom<T>(
    factory: (
      tui: TUI,
      theme: Theme,
      keybindings: KeybindingsManager,
      done: (result: T) => void,
    ) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
    options?: {
      overlay?: boolean;
      overlayOptions?: OverlayOptions | (() => OverlayOptions);
      onHandle?: (handle: OverlayHandle) => void;
    },
  ): Promise<T>;

  pasteToEditor(text: string): void;

  setEditorText(text: string): void;

  getEditorText(): string;

  editor(title: string, prefill?: string): Promise<string | undefined>;

  addAutocompleteProvider(factory: (current: AutocompleteProvider) => AutocompleteProvider): void;

  setEditorComponent(factory: EditorFactory | undefined): void;

  getEditorComponent(): EditorFactory | undefined;

  readonly theme: Theme;

  getAllThemes(): { name: string; path: string | undefined }[];

  getTheme(name: string): Theme | undefined;

  setTheme(theme: string | Theme): { success: boolean; error?: string };

  getToolsExpanded(): boolean;

  setToolsExpanded(expanded: boolean): void;
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface CompactOptions {
  customInstructions?: string;
  onComplete?: (result: CompactionResult) => void;
  onError?: (error: Error) => void;
}

export interface ExtensionContext {
  ui: ExtensionUIContext;
  hasUI: boolean;
  cwd: string;
  sessionManager: ReadonlySessionManager;
  modelRegistry: ModelRegistry;
  model: Model | undefined;
  isIdle(): boolean;
  signal: AbortSignal | undefined;
  abort(): void;
  hasPendingMessages(): boolean;
  shutdown(): void;
  getContextUsage(): ContextUsage | undefined;
  compact(options?: CompactOptions): void;
  getSystemPrompt(): string;
}

export interface ExtensionCommandContext extends ExtensionContext {
  waitForIdle(): Promise<void>;

  newSession(options?: {
    parentSession?: string;
    setup?: (sessionManager: SessionManager) => Promise<void>;
    withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
  }): Promise<{ cancelled: boolean }>;

  fork(
    entryId: string,
    options?: {
      position?: "before" | "at";
      withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
    },
  ): Promise<{ cancelled: boolean }>;

  navigateTree(
    targetId: string,
    options?: {
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
    },
  ): Promise<{ cancelled: boolean }>;

  switchSession(
    sessionPath: string,
    options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
  ): Promise<{ cancelled: boolean }>;

  reload(): Promise<void>;
}

export interface ReplacedSessionContext extends ExtensionCommandContext {
  sendMessage<T = unknown>(
    message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): Promise<void>;

  sendUserMessage(
    content: string | (TextContent | ImageContent)[],
    options?: { deliverAs?: "steer" | "followUp" },
  ): Promise<void>;
}

export interface ToolRenderResultOptions {
  expanded: boolean;
  isPartial: boolean;
}

export interface ToolRenderContext<
  TState = unknown,
  TArgs = unknown,
> extends ToolRenderResultOptions {
  args: TArgs;
  toolCallId: string;
  invalidate: () => void;
  lastComponent: Component | undefined;
  state: TState;
  cwd: string;
  executionStarted: boolean;
  argsComplete: boolean;
  showImages: boolean;
  isError: boolean;
}

type BivariantCallback<TArgs extends unknown[], TResult> = {
  bivarianceHack(...args: TArgs): TResult;
}["bivarianceHack"];

export interface ToolDefinition<
  TParams extends TSchema = TSchema,
  TDetails = unknown,
  TState = unknown,
> extends Pick<
  AgentTool<TParams, TDetails>,
  | "name"
  | "label"
  | "hideFromChannelProgress"
  | "resultContentSource"
  | "description"
  | "parameters"
  | "outputSchema"
  | "prepareArguments"
  | "async"
  | "interruptible"
  | "executionMode"
> {
  promptSnippet?: string;
  promptGuidelines?: string[];
  renderShell?: "default" | "self";

  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<TDetails>>;

  renderCall?: BivariantCallback<
    [args: Static<TParams>, theme: Theme, context: ToolRenderContext<TState, Static<TParams>>],
    Component
  >;

  renderResult?: BivariantCallback<
    [
      result: AgentToolResult<TDetails>,
      options: ToolRenderResultOptions,
      theme: Theme,
      context: ToolRenderContext<TState, Static<TParams>>,
    ],
    Component
  >;
}

export interface ResourcesDiscoverEvent {
  type: "resources_discover";
  cwd: string;
  reason: "startup" | "reload";
}

export interface ResourcesDiscoverResult {
  skillPaths?: string[];
  promptPaths?: string[];
  themePaths?: string[];
}

export interface SessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

interface SessionBeforeSwitchEvent {
  type: "session_before_switch";
  reason: "new" | "resume";
  targetSessionFile?: string;
}

interface SessionBeforeForkEvent {
  type: "session_before_fork";
  entryId: string;
  position: "before" | "at";
}

export interface SessionShutdownEvent {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
  targetSessionFile?: string;
}

export interface TreePreparation {
  targetId: string;
  oldLeafId: string | null;
  commonAncestorId: string | null;
  entriesToSummarize: SessionEntry[];
  userWantsSummary: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}

interface SessionBeforeTreeEvent {
  type: "session_before_tree";
  preparation: TreePreparation;
  signal: AbortSignal;
}

interface SessionTreeEvent {
  type: "session_tree";
  newLeafId: string | null;
  oldLeafId: string | null;
  summaryEntry?: BranchSummaryEntry;
  fromExtension?: boolean;
}

export interface ContextEvent {
  type: "context";
  messages: AgentMessage[];
}

export interface BeforeProviderRequestEvent {
  type: "before_provider_request";
  payload: unknown;
}

interface AfterProviderResponseEvent {
  type: "after_provider_response";
  status: number;
  headers: Record<string, string>;
}

export interface BeforeAgentStartEvent {
  type: "before_agent_start";
  prompt: string;
  images?: ImageContent[];
  systemPrompt: string;
  systemPromptOptions: BuildSystemPromptOptions;
}

type RuntimeAgentEvent<Type extends AgentEvent["type"]> = Extract<AgentEvent, { type: Type }>;

interface AgentStartEvent extends RuntimeAgentEvent<"agent_start"> {}

interface AgentEndEvent extends RuntimeAgentEvent<"agent_end"> {}

interface AgentSettledEvent {
  type: "agent_settled";
}

export interface TurnStartEvent extends RuntimeAgentEvent<"turn_start"> {
  turnIndex: number;
  timestamp: number;
}

export interface TurnEndEvent extends RuntimeAgentEvent<"turn_end"> {
  turnIndex: number;
}

export interface MessageStartEvent extends RuntimeAgentEvent<"message_start"> {}

export interface MessageUpdateEvent extends RuntimeAgentEvent<"message_update"> {}

export interface MessageEndEvent extends RuntimeAgentEvent<"message_end"> {}

export interface ToolExecutionStartEvent extends Omit<
  RuntimeAgentEvent<"tool_execution_start">,
  "hideFromChannelProgress"
> {}

export interface ToolExecutionUpdateEvent extends Omit<
  RuntimeAgentEvent<"tool_execution_update">,
  "hideFromChannelProgress"
> {}

export interface ToolExecutionEndEvent extends Omit<
  RuntimeAgentEvent<"tool_execution_end">,
  "assistantTurnId" | "executionStarted" | "errorKind" | "hideFromChannelProgress"
> {}

interface ModelSelectEvent {
  type: "model_select";
  model: Model;
  previousModel: Model | undefined;
  source: "set" | "cycle" | "restore";
}

export interface ThinkingLevelSelectEvent {
  type: "thinking_level_select";
  level: ThinkingLevel;
  previousLevel: ThinkingLevel;
}

export interface UserBashEvent {
  type: "user_bash";
  command: string;
  excludeFromContext: boolean;
  cwd: string;
}

export type InputSource = "interactive" | "rpc" | "extension";

export interface InputEvent {
  type: "input";
  text: string;
  images?: ImageContent[];
  source: InputSource;
}

export type InputEventResult =
  | { action: "continue" }
  | { action: "transform"; text: string; images?: ImageContent[] }
  | { action: "handled" };

interface ToolCallEventBase<TName extends string, TInput> {
  type: "tool_call";
  toolCallId: string;
  toolName: TName;
  input: TInput;
}

export type ToolCallEvent =
  | ToolCallEventBase<"bash", BashToolInput>
  | ToolCallEventBase<"read", ReadToolInput>
  | ToolCallEventBase<"edit", EditToolInput>
  | ToolCallEventBase<"write", WriteToolInput>
  | ToolCallEventBase<"grep", GrepToolInput>
  | ToolCallEventBase<"find", FindToolInput>
  | ToolCallEventBase<"ls", LsToolInput>
  | ToolCallEventBase<string, Record<string, unknown>>;

interface ToolResultEventBase<TName extends string, TDetails> {
  type: "tool_result";
  toolCallId: string;
  toolName: TName;
  input: Record<string, unknown>;
  content: (TextContent | ImageContent)[];
  details: TDetails;
  isError: boolean;
  terminate?: boolean;
}

export type ToolResultEvent =
  | ToolResultEventBase<"bash", BashToolDetails | undefined>
  | ToolResultEventBase<"read", ReadToolDetails | undefined>
  | ToolResultEventBase<"edit", EditToolDetails | undefined>
  | ToolResultEventBase<"write", undefined>
  | ToolResultEventBase<"grep", GrepToolDetails | undefined>
  | ToolResultEventBase<"find", FindToolDetails | undefined>
  | ToolResultEventBase<"ls", LsToolDetails | undefined>
  | ToolResultEventBase<string, unknown>;

export type ExtensionEvent =
  | ResourcesDiscoverEvent
  | (
      | SessionStartEvent
      | SessionBeforeSwitchEvent
      | SessionBeforeForkEvent
      | SessionBeforeCompactEvent
      | SessionCompactEvent
      | SessionShutdownEvent
      | SessionBeforeTreeEvent
      | SessionTreeEvent
    )
  | ContextEvent
  | BeforeProviderRequestEvent
  | AfterProviderResponseEvent
  | BeforeAgentStartEvent
  | AgentStartEvent
  | AgentEndEvent
  | AgentSettledEvent
  | TurnStartEvent
  | TurnEndEvent
  | MessageStartEvent
  | MessageUpdateEvent
  | MessageEndEvent
  | ToolExecutionStartEvent
  | ToolExecutionUpdateEvent
  | ToolExecutionEndEvent
  | ModelSelectEvent
  | ThinkingLevelSelectEvent
  | UserBashEvent
  | InputEvent
  | ToolCallEvent
  | ToolResultEvent;

export interface ContextEventResult {
  messages?: AgentMessage[];
}

export interface ToolCallEventResult {
  block?: boolean;
  reason?: string;
}

export interface UserBashEventResult {
  operations?: BashOperations;
  result?: BashResult;
}

export interface ToolResultEventResult extends AfterToolCallResult {}

export interface MessageEndEventResult {
  message?: AgentMessage;
}

export interface BeforeAgentStartEventResult {
  message?: Pick<CustomMessage, "customType" | "content" | "display" | "details">;
  systemPrompt?: string;
}

export interface SessionBeforeSwitchResult {
  cancel?: boolean;
}

export interface SessionBeforeForkResult {
  cancel?: boolean;
  skipConversationRestore?: boolean;
}

export interface SessionBeforeCompactResult {
  cancel?: boolean;
  compaction?: CompactionResult;
}

export interface SessionBeforeTreeResult {
  cancel?: boolean;
  summary?: {
    summary: string;
    details?: unknown;
  };
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}

interface MessageRenderOptions {
  expanded: boolean;
}

export type MessageRenderer<T = unknown> = (
  message: CustomMessage<T>,
  options: MessageRenderOptions,
  theme: Theme,
) => Component | undefined;

export interface RegisteredCommand {
  name: string;
  sourceInfo: SourceInfo;
  description?: string;
  getArgumentCompletions?: (
    argumentPrefix: string,
  ) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

export interface ResolvedCommand extends RegisteredCommand {
  invocationName: string;
}

// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
type ExtensionHandler<E, R = undefined> = (
  event: E,
  ctx: ExtensionContext,
) => Promise<R | void> | R | void;

export interface ExtensionAPI {
  on(
    event: "resources_discover",
    handler: ExtensionHandler<ResourcesDiscoverEvent, ResourcesDiscoverResult>,
  ): void;
  on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): void;
  on(
    event: "session_before_switch",
    handler: ExtensionHandler<SessionBeforeSwitchEvent, SessionBeforeSwitchResult>,
  ): void;
  on(
    event: "session_before_fork",
    handler: ExtensionHandler<SessionBeforeForkEvent, SessionBeforeForkResult>,
  ): void;
  on(
    event: "session_before_compact",
    handler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
  ): void;
  on(event: "session_compact", handler: ExtensionHandler<SessionCompactEvent>): void;
  on(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): void;
  on(
    event: "session_before_tree",
    handler: ExtensionHandler<SessionBeforeTreeEvent, SessionBeforeTreeResult>,
  ): void;
  on(event: "session_tree", handler: ExtensionHandler<SessionTreeEvent>): void;
  on(event: "context", handler: ExtensionHandler<ContextEvent, ContextEventResult>): void;
  on(
    event: "before_provider_request",
    handler: ExtensionHandler<BeforeProviderRequestEvent, unknown>,
  ): void;
  on(event: "after_provider_response", handler: ExtensionHandler<AfterProviderResponseEvent>): void;
  on(
    event: "before_agent_start",
    handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>,
  ): void;
  on(event: "agent_start", handler: ExtensionHandler<AgentStartEvent>): void;
  on(event: "agent_end", handler: ExtensionHandler<AgentEndEvent>): void;
  on(event: "agent_settled", handler: ExtensionHandler<AgentSettledEvent>): void;
  on(event: "turn_start", handler: ExtensionHandler<TurnStartEvent>): void;
  on(event: "turn_end", handler: ExtensionHandler<TurnEndEvent>): void;
  on(event: "message_start", handler: ExtensionHandler<MessageStartEvent>): void;
  on(event: "message_update", handler: ExtensionHandler<MessageUpdateEvent>): void;
  on(event: "message_end", handler: ExtensionHandler<MessageEndEvent, MessageEndEventResult>): void;
  on(event: "tool_execution_start", handler: ExtensionHandler<ToolExecutionStartEvent>): void;
  on(event: "tool_execution_update", handler: ExtensionHandler<ToolExecutionUpdateEvent>): void;
  on(event: "tool_execution_end", handler: ExtensionHandler<ToolExecutionEndEvent>): void;
  on(event: "model_select", handler: ExtensionHandler<ModelSelectEvent>): void;
  on(event: "thinking_level_select", handler: ExtensionHandler<ThinkingLevelSelectEvent>): void;
  on(event: "tool_call", handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): void;
  on(event: "tool_result", handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>): void;
  on(event: "user_bash", handler: ExtensionHandler<UserBashEvent, UserBashEventResult>): void;
  on(event: "input", handler: ExtensionHandler<InputEvent, InputEventResult>): void;

  registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = unknown>(
    tool: ToolDefinition<TParams, TDetails, TState>,
  ): void;

  registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void;

  registerShortcut(
    shortcut: KeyId,
    options: Omit<ExtensionShortcut, "shortcut" | "extensionPath">,
  ): void;

  registerFlag(name: string, options: Omit<ExtensionFlag, "name" | "extensionPath">): void;

  getFlag(name: string): boolean | string | undefined;

  registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void;

  sendMessage<T = unknown>(
    message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;

  sendUserMessage(
    content: string | (TextContent | ImageContent)[],
    options?: { deliverAs?: "steer" | "followUp" },
  ): void;

  /** @deprecated Await appendEntryAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  appendEntry(customType: string, data?: unknown): void;

  appendEntryAsync(customType: string, data?: unknown): Promise<string>;

  /** @deprecated Await setSessionNameAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  setSessionName(name: string): void;

  setSessionNameAsync(name: string): Promise<void>;

  getSessionName(): string | undefined;

  /** @deprecated Await setLabelAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  setLabel(entryId: string, label: string | undefined): void;

  setLabelAsync(entryId: string, label: string | undefined): Promise<void>;

  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;

  getActiveTools(): string[];

  getAllTools(): ToolInfo[];

  setActiveTools(toolNames: string[]): void;

  getCommands(): SlashCommandInfo[];

  setModel(model: Model): Promise<boolean>;

  getThinkingLevel(): ThinkingLevel;

  setThinkingLevel(level: ThinkingLevel): Promise<void>;

  registerProvider(name: string, config: ProviderConfig): void;

  unregisterProvider(name: string): void;

  events: EventBus;
}

export type ExtensionFactory = (api: ExtensionAPI) => void | Promise<void>;

export interface RegisteredTool {
  definition: ToolDefinition;
  sourceInfo: SourceInfo;
}

export interface ExtensionFlag {
  name: string;
  description?: string;
  type: "boolean" | "string";
  default?: boolean | string;
  extensionPath: string;
}

export interface ExtensionShortcut {
  shortcut: KeyId;
  description?: string;
  handler: (ctx: ExtensionContext) => Promise<void> | void;
  extensionPath: string;
}

export type SetSessionNameHandler = ExtensionAPI["setSessionName"];
export type GetSessionNameHandler = ExtensionAPI["getSessionName"];
export type RefreshToolsHandler = () => void;

export type ToolInfo = Pick<ToolDefinition, "name" | "description" | "parameters"> & {
  sourceInfo: SourceInfo;
};

export interface ExtensionRuntimeState {
  flagValues: Map<string, boolean | string>;
  pendingProviderRegistrations: Array<{
    name: string;
    config: ProviderConfig;
    extensionPath: string;
  }>;
  assertActive: () => void;
  invalidate: (message?: string) => void;
  registerProvider: (name: string, config: ProviderConfig, extensionPath?: string) => void;
  unregisterProvider: (name: string, extensionPath?: string) => void;
}

/**
 * Action implementations for ExtensionAPI methods.
 * Provided to runner.initialize(), copied into the shared runtime.
 * @deprecated Use ExtensionActionsV2. Supported through 2026-12-31. Removal in the first January 2027 stable release.
 */
export interface ExtensionActions extends Pick<
  ExtensionAPI,
  | "sendMessage"
  | "sendUserMessage"
  | "appendEntry"
  | "setSessionName"
  | "getSessionName"
  | "setLabel"
  | "getActiveTools"
  | "getAllTools"
  | "setActiveTools"
  | "getCommands"
  | "setModel"
  | "getThinkingLevel"
  | "setThinkingLevel"
> {
  refreshTools: RefreshToolsHandler;
}

export interface ExtensionActionsV2
  extends
    ExtensionActions,
    Pick<ExtensionAPI, "appendEntryAsync" | "setSessionNameAsync" | "setLabelAsync"> {}

export interface ExtensionContextActions extends Pick<
  ExtensionContext,
  | "isIdle"
  | "abort"
  | "hasPendingMessages"
  | "shutdown"
  | "getContextUsage"
  | "compact"
  | "getSystemPrompt"
> {
  getModel: () => ExtensionContext["model"];
  getSignal: () => ExtensionContext["signal"];
}

export interface ExtensionCommandContextActions extends Pick<
  ExtensionCommandContext,
  "waitForIdle" | "newSession" | "fork" | "navigateTree" | "switchSession" | "reload"
> {}

/**
 * Full runtime = state + actions.
 * Created by loader with throwing action stubs, completed by runner.initialize().
 * @deprecated Use ExtensionRuntimeV2. Supported through 2026-12-31. Removal in the first January 2027 stable release.
 */
export interface ExtensionRuntime
  extends
    ExtensionRuntimeState,
    ExtensionActions,
    Partial<
      Pick<ExtensionActionsV2, "appendEntryAsync" | "setSessionNameAsync" | "setLabelAsync">
    > {}

export interface ExtensionRuntimeV2 extends ExtensionRuntimeState, ExtensionActionsV2 {}

export interface Extension {
  path: string;
  resolvedPath: string;
  sourceInfo: SourceInfo;
  handlers: Map<string, ((...args: unknown[]) => Promise<unknown>)[]>;
  tools: Map<string, RegisteredTool>;
  messageRenderers: Map<string, MessageRenderer>;
  commands: Map<string, RegisteredCommand>;
  flags: Map<string, ExtensionFlag>;
  shortcuts: Map<KeyId, ExtensionShortcut>;
}

export interface LoadExtensionsResult {
  extensions: Extension[];
  errors: Array<{ path: string; error: string }>;
  runtime: ExtensionRuntime;
}

export interface ExtensionError {
  extensionPath: string;
  event: string;
  error: string;
  stack?: string;
}
