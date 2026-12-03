// Node-host plugin command contracts, including the opt-in duplex transport.
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ComputerDesktopSession } from "./computer-desktop.js";

export type OpenClawPluginNodeHostCommandAvailabilityContext = {
  /** Node-local configuration used to build this host's Gateway declaration. */
  config: OpenClawConfig;
  /** Node-host process environment. */
  env: NodeJS.ProcessEnv;
};

export type OpenClawPluginNodeHostCommandIo = {
  emitChunk(chunk: string): Promise<void>;
  onInput(callback: (payloadJSON: string) => void): void;
  /** Complete binary messages; available when the node host dispatches a duplex command. */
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
  /**
   * Stable HOME owned by this workspace binding. Runtime-private metadata belongs
   * under .openclaw-worker so the existing retention owner collects it on retirement.
   */
  homeDir?: string;
  release: () => void;
  /** Host-local provider custody, bound to this lease and invocation; never a wire environment override. */
  processEnvironment?: {
    prepare: (sanitizedEnv: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    /** Revalidate synchronously at the final process effect after awaited preparation. */
    assertCurrent: () => void;
    redactOutput: (text: string) => string;
  };
};

export type OpenClawPluginNodeHostCommandContext = {
  /** Emit one node-owned event through the active Gateway connection. */
  sendNodeEvent(event: string, payload: unknown): Promise<unknown>;
  /** Agent session that owns this invocation, when the caller supplied one. */
  sessionKey?: string;
  /** Aborts when the Gateway cancels this specific node-host invocation. */
  signal?: AbortSignal;
  /** Prepare local exec policy; call the returned guard synchronously immediately before spawn. */
  prepareExecAuthorization?: (source: "human-approved" | "session-full") => () => void;
  /** @deprecated Use acquireManagedWorkspaceAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  acquireManagedWorkspace?: (request: OpenClawPluginNodeWorkspace) => {
    workspaceDir: string;
    /** Stable HOME owned and validated by this exact prepared workspace binding. */
    homeDir?: string;
    release: () => void;
  };
  /** Protect an exact node-owned workspace after durable worker-backed binding validation. */
  acquireManagedWorkspaceAsync?: (
    request: OpenClawPluginNodeWorkspace,
  ) => Promise<OpenClawPluginNodeWorkspaceLease>;
};

type OpenClawPluginNodeHostCommandBase = {
  command: string;
  cap?: string;
  dangerous?: boolean;
  /** Settle node-local startup before the initial capability declaration; registration stays synchronous. */
  prepare?: (context: OpenClawPluginNodeHostCommandAvailabilityContext) => Promise<void> | void;
  /** Return false to omit this command and capability from the node declaration. */
  isAvailable?: (context: OpenClawPluginNodeHostCommandAvailabilityContext) => boolean;
  /** Watch availability; node shutdown awaits the returned cleanup callback. */
  watchAvailability?: (
    context: OpenClawPluginNodeHostCommandAvailabilityContext,
    onChange: () => void,
  ) => (() => void | Promise<void>) | void;
  /** Release command-owned state when the active Gateway connection closes. */
  onDisconnect?: () => Promise<void> | void;
  /** Return false only when retained work and cleanup are idle; an absent hook defers auto-update. */
  hasActiveWork?: () => boolean;
  /** Synchronous Computer Use declaration; must not acquire a driver or probe native availability. */
  computerUse?: (context: OpenClawPluginNodeHostCommandAvailabilityContext) => unknown;
  /** Borrow this command's capture/input owner for a paired desktop viewer. */
  openDesktop?: (context: {
    signal: AbortSignal;
    assertCurrent(): void;
  }) => Promise<ComputerDesktopSession>;
  agentTool?: {
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
    /** Platforms where this tool is allowlisted by default; omit for explicit config only. */
    defaultPlatforms?: Array<"ios" | "android" | "macos" | "windows" | "linux" | "unknown">;
    mcp?: { server: string; tool: string };
  };
};

export type OpenClawPluginNodeHostCommand = OpenClawPluginNodeHostCommandBase & {
  // Not a discriminated handle signature: a union of different arities makes
  // plain `command.handle(params)` uncallable for consumers holding the union.
  // true requires IO; optional commands also retain their unary invocation.
  duplex?: boolean | "optional";
  handle: (
    paramsJSON?: string | null,
    io?: OpenClawPluginNodeHostCommandIo,
    context?: OpenClawPluginNodeHostCommandContext,
  ) => Promise<string>;
};
