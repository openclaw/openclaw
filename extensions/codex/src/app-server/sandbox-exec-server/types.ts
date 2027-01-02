import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import type { SandboxContext } from "openclaw/plugin-sdk/sandbox";
import type { CodexAppServerClient } from "../client.js";
import type { CodexNativeProcessClient } from "../native-process-authority.js";
import type { JsonObject, JsonValue } from "../protocol.js";
import type { SandboxChild, SandboxChildOwner } from "./sandbox-child.js";

export type JsonRpcRequest = {
  id?: string | number;
  method?: string;
  params?: JsonValue;
};

export type CodexSandboxExecMessageTransport = {
  send: (message: JsonObject) => void;
  isOpen: () => boolean;
};

export type CodexSandboxExecSessionNotifications = {
  send: (method: string, params: JsonObject) => void;
  signal: AbortSignal;
};

export type ProcessChunk = {
  seq: number;
  stream: "stdout" | "stderr" | "pty";
  chunk: string;
};

export type DirectoryEntry = {
  fileName: string;
  isDirectory: boolean;
  isFile: boolean;
};

export type FsAccessMode = "read" | "write" | "none";

export type ResolvedFsSandboxEntry =
  | {
      kind: "path";
      path: string;
      access: FsAccessMode;
    }
  | {
      kind: "glob";
      pattern: string;
      matcher: (target: string) => boolean;
      literalPrefix: string;
      access: FsAccessMode;
    };

export type ResolvedFsSandboxPolicy = {
  unrestricted: boolean;
  entries: ResolvedFsSandboxEntry[];
};

export type HttpHeader = {
  name: string;
  value: string;
};

export type ManagedProcess = {
  processId: string;
  chunks: ProcessChunk[];
  retainedOutputBytes: number;
  nextSeq: number;
  exited: boolean;
  exitCode: number | null;
  closed: boolean;
  failure: string | null;
  tty: boolean;
  pipeStdin: boolean;
  terminationRequested: boolean;
  child: SandboxChild | null;
  startPromise?: Promise<void>;
  /** Aborted by termination so a start still queued behind backend admission can finish. */
  preparation: AbortController;
  inputTail?: Promise<void>;
  evictionTimer?: ReturnType<typeof setTimeout>;
  waiters: Array<() => void>;
  emitNotification: (method: string, params: JsonObject) => void;
  evictProcess: () => void;
};

type OpenClawExecServerLease = {
  environmentId: string;
  authPath: string;
  refCount: number;
  closed: boolean;
  url: string;
  sandbox: SandboxContext;
  server: {
    clients: Iterable<{ close: (code?: number, reason?: string) => void }>;
    close: (callback: (error?: Error) => void) => void;
  };
  children: Set<SandboxChildOwner>;
  cleanupTasks: Set<Promise<void>>;
};

export type OpenClawExecServer = OpenClawExecServerLease & {
  clients: Map<CodexAppServerClient, { unsubscribe: () => void; authorityPath?: string }>;
  processAuthorities?: Map<string, CodexNativeProcessClient>;
  backend: NonNullable<SandboxContext["backend"]>;
  fsBridge: NonNullable<SandboxContext["fsBridge"]>;
  readonly networkIsolated: boolean;
};

export type CodexNodeExecServerLease = {
  id: string;
  channel: Awaited<ReturnType<PluginRuntime["nodes"]["openDuplex"]>>;
  claimed: boolean;
  closed: boolean;
  closeRelay?: () => void;
  onDisconnected?: (error: Error) => void;
  onChannelClosed?: (result: { failed: boolean; error?: unknown }) => void;
};

export type OpenClawNodeExecServer = OpenClawExecServerLease & {
  node: {
    id: string;
    leases: Map<string, CodexNodeExecServerLease>;
  };
};

export type OpenClawLeasedExecServer = OpenClawExecServer | OpenClawNodeExecServer;
