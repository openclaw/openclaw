import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";

type NativeSubagentSpawnParams = {
  requestId: string;
  task: string;
  profile?: string;
  taskName?: string;
  label?: string;
  model?: string;
  thinking?: string;
  cyberAccessProgram?: CyberAccessProgram;
  fastMode?: boolean | "auto" | "ultrafast";
  context?: "fork" | "isolated";
  blind?: boolean;
  runTimeoutSeconds?: number;
  outputSchema?: Record<string, unknown>;
};

export type NativeSubagentSelection = {
  requested: {
    model?: string;
    thinking?: string;
    cyberAccessProgram?: CyberAccessProgram;
    fastMode?: boolean | "auto" | "ultrafast";
  };
  resolved?: {
    model?: string;
    thinking?: string;
    cyberAccessProgram?: CyberAccessProgram;
    fastMode?: boolean | "auto" | "ultrafast";
  };
  observed?: {
    model?: string;
    thinking?: string;
    cyberAccessProgram?: CyberAccessProgram;
    fastMode?: boolean | "auto" | "ultrafast";
  };
};

export type NativeSubagentAccepted = {
  runId: string;
  childSessionKey: string;
  completionMode: "collect";
  selection?: NativeSubagentSelection;
};

type NativeSubagentCollectParams = {
  ids: string[];
  timeoutSeconds?: number;
  awaitResults?: boolean;
};

type NativeSubagentCollection = {
  completed: Array<{
    runId: string;
    sessionKey: string;
    status: "done" | "failed" | "interrupted" | "killed" | "timeout";
    result: string;
    resultTruncated?: true;
    structured?: unknown;
    error?: string;
    schemaError?: string;
    label?: string;
    usage?: { inputTokens: number; outputTokens: number };
    selection?: NativeSubagentSelection;
  }>;
  pending: string[];
  errors?: Array<{ runId: string; error: "not_found" | "not_owner" }>;
  success?: false;
};

export type NativeSubagentRuntime = {
  spawn(params: NativeSubagentSpawnParams): Promise<NativeSubagentAccepted>;
  collect(params: NativeSubagentCollectParams): Promise<NativeSubagentCollection>;
  list?(
    this: void,
    params?: { status?: NativeSubagentChild["status"] },
  ): Promise<NativeSubagentChild[]>;
};

type NativeSubagentChild = {
  runId: string;
  childSessionKey: string;
  requestId: string;
  label?: string;
  status:
    | "queued"
    | "running"
    | "interrupted"
    | "terminal"
    | "done"
    | "failed"
    | "killed"
    | "timeout";
};
