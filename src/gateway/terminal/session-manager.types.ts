import type {
  TerminalExitEvent,
  TerminalOpenResult,
} from "../../../packages/gateway-protocol/src/schema/terminal.js";
import type { TerminalUploadFile, TerminalUploadResult } from "../../infra/terminal-file-upload.js";
import type { spawnTerminalPty } from "../../process/terminal-pty.js";
import type { TerminalBackend } from "./backend.js";
import type { TerminalOutputController } from "./output-flow-control.js";
import type { TerminalOutputRing } from "./output-ring.js";

export type TerminalEventSink = (connId: string, event: string, payload: unknown) => void;

export type TerminalExitReason = NonNullable<TerminalExitEvent["reason"]>;

export type AgentTerminalOwner = {
  kind: "agent";
  agentSessionKey: string;
  agentSessionId: string;
  agentId: string;
};

export type TerminalOwner = { kind: "conn"; connId: string } | AgentTerminalOwner;

export type AgentTerminalSessionDrain = {
  drained: Promise<void>;
  hasWork(): boolean;
  release(): void;
};

export type TerminalSession = {
  id: string;
  owner: TerminalOwner | null;
  viewers: Set<string>;
  unadoptedViewerConnId?: string;
  agentId: string;
  cwd: string;
  shell: string;
  title?: string;
  backend: TerminalBackend;
  restartable: boolean;
  previousSessionId?: string;
  stageUpload: (file: TerminalUploadFile) => Promise<TerminalUploadResult>;
  closed: boolean;
  createdAtMs: number;
  buffer: TerminalOutputRing;
  output: TerminalOutputController;
  reaper: ReturnType<typeof setTimeout> | null;
  detachedAtMs: number | null;
  lastActivityAtMs: number;
};

export type TerminalSessionManagerOptions = {
  disableGatewayLocalTerminals?: boolean;
  withOpenAdmission?: (
    request: TerminalOpenRequest,
    run: (request: TerminalOpenRequest) => Promise<TerminalOpenOutcome>,
  ) => Promise<TerminalOpenOutcome>;
  emit: TerminalEventSink;
  getBufferedAmount?: (connId: string) => number | undefined;
  spawn?: typeof spawnTerminalPty;
  maxSessions?: number;
  detachGraceMs?: number;
  maxDetachedSessions?: number;
  scrollbackChars?: number;
};

export type TerminalOpenRequest = {
  owner: TerminalOwner;
  viewerConnId?: string;
  agentId: string;
  cwd: string;
  shell: string;
  title?: string;
  args: string[];
  cols: number;
  rows: number;
  env: Record<string, string>;
  signal?: AbortSignal;
  executionHost?: "gateway" | "node";
  restartable?: boolean;
  previousSessionId?: string;
  createBackend?: () => Promise<TerminalBackend>;
  stageUpload?: (file: TerminalUploadFile) => Promise<TerminalUploadResult>;
};

export type TerminalOpenOutcome =
  | ({ ok: true; reused?: boolean } & Omit<TerminalOpenResult, "confined" | "title">)
  | { ok: false; code: "limit" | "spawn_failed" | "closed" | "disabled"; message: string };

export type TerminalAgentActionOutcome =
  | { ok: true }
  | { ok: false; code: "session_unavailable" | "backend_failed" };

export type TerminalPendingOpen = {
  agentId: string;
  abortMessage?: string;
  abort(message: string): void;
};
