import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ComputerDesktopSession } from "./computer-desktop.js";

export type OpenClawPluginNodeHostCommandAvailabilityContext = {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
};

export type OpenClawPluginNodeHostCommandIo = {
  emitChunk(chunk: string): Promise<void>;
  onInput(callback: (payloadJSON: string) => void): void;
  frames?: {
    send(message: Uint8Array): Promise<void>;
    onMessage(listener: (message: Uint8Array) => void | Promise<void>): () => void;
  };
  signal: AbortSignal;
};

export type OpenClawPluginNodeWorkspace = {
  workspaceDir: string;
  environmentId: string;
  sessionId: string;
  ownerEpoch: number;
  sessionKey: string;
};

export type OpenClawPluginNodeWorkspaceLease = {
  workspaceDir: string;
  homeDir?: string;
  release: () => void;
  processEnvironment?: {
    prepare: (sanitizedEnv: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    assertCurrent: () => void;
    redactOutput: (text: string) => string;
  };
};

export type OpenClawPluginNodeHostCommandContext = {
  sendNodeEvent(event: string, payload: unknown): Promise<unknown>;
  sessionKey?: string;
  signal?: AbortSignal;
  prepareExecAuthorization?: (source: "human-approved" | "session-full") => () => void;
  /** @deprecated Use acquireManagedWorkspaceAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  acquireManagedWorkspace?: (request: OpenClawPluginNodeWorkspace) => {
    workspaceDir: string;
    homeDir?: string;
    release: () => void;
  };
  acquireManagedWorkspaceAsync?: (
    request: OpenClawPluginNodeWorkspace,
  ) => Promise<OpenClawPluginNodeWorkspaceLease>;
};

type OpenClawPluginNodeHostCommandBase = {
  command: string;
  cap?: string;
  dangerous?: boolean;
  prepare?: (context: OpenClawPluginNodeHostCommandAvailabilityContext) => Promise<void> | void;
  isAvailable?: (context: OpenClawPluginNodeHostCommandAvailabilityContext) => boolean;
  watchAvailability?: (
    context: OpenClawPluginNodeHostCommandAvailabilityContext,
    onChange: () => void,
  ) => (() => void | Promise<void>) | void;
  onDisconnect?: () => Promise<void> | void;
  hasActiveWork?: () => boolean;
  /** Reads this machine's agent databases; node updates wait until the new release can read them. */
  readsLocalAgentSessions?: boolean;
  computerUse?: (context: OpenClawPluginNodeHostCommandAvailabilityContext) => unknown;
  openDesktop?: (context: {
    signal: AbortSignal;
    assertCurrent(): void;
  }) => Promise<ComputerDesktopSession>;
  agentTool?: {
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
    defaultPlatforms?: Array<"ios" | "android" | "macos" | "windows" | "linux" | "unknown">;
    mcp?: { server: string; tool: string };
  };
};

export type OpenClawPluginNodeHostCommand = OpenClawPluginNodeHostCommandBase & {
  duplex?: boolean | "optional";
  handle: (
    paramsJSON?: string | null,
    io?: OpenClawPluginNodeHostCommandIo,
    context?: OpenClawPluginNodeHostCommandContext,
  ) => Promise<string>;
};
