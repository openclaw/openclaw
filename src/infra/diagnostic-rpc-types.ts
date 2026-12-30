import type { GatewayClientId } from "../../packages/gateway-protocol/src/client-info.js";
import type { ErrorCode } from "../../packages/gateway-protocol/src/gateway-error-codes.js";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/schema/sessions-list.js";

export type SessionEventRowsResetCause =
  | "close"
  | "delivery-lost"
  | "generation"
  | "evicted"
  | "projection";

export type SessionsListBaseMissReason = "unknown-base" | "all-rows-changed";
export type ChatHistoryResetReason =
  | "transcript-edit"
  | "invalid-cursor"
  | "missing-transcript"
  | "unsupported"
  | "too-large"
  | "history-marker"
  | "display-refresh"
  | "pending-error"
  | "unknown";

type SessionsListAttribution = {
  clientKind: GatewayClientId;
  source: "wire" | "internal";
  callerSource: NonNullable<SessionsListParams["source"]> | "unspecified";
  rowMode: NonNullable<SessionsListParams["rowMode"]> | "full" | "other";
  filter: "search" | "children" | "owner" | "involving" | "active" | "general";
};

type DiagnosticGatewayRpcFields = {
  type: "gateway.rpc";
  method: string;
} & (
  | {
      phase: "received";
      clientKind?: "control-ui" | "macos" | "ios" | "android" | "cli" | "node" | "plugin" | "other";
      cronList?: {
        clientKind: GatewayClientId;
        source: "wire" | "internal";
        scope: "global" | "agent" | "session";
        compact: boolean;
        page: "first" | "append";
      };
      sessionsList?: SessionsListAttribution;
      modelsList?: {
        clientKind: GatewayClientId;
        source: "wire" | "internal";
        view: "default" | "configured" | "provider-config" | "all" | "other";
        scope: "global" | "agent" | "session" | "auth-profile";
        refresh: boolean;
        preparedOnly: boolean;
      };
    }
  | {
      phase: "response";
      outcome: "ok" | "error" | "unavailable" | "suppressed";
      durationMs: number;
      errorCode?: ErrorCode | "other";
      firstResponse?: boolean;
      responseBytes?: number;
      sessionsList?: SessionsListAttribution & {
        rowsOutcome: "unchanged" | "delta" | "full-no-base" | "full-with-base" | "not-sidebar";
        baseMissReason?: SessionsListBaseMissReason;
      };
      chatHistory?: {
        clientKind: GatewayClientId;
        source: "wire" | "internal";
        shape: "cursor" | "older" | "pending" | "receipt" | "anchor" | "tail";
        limitBucket: "<=20" | "<=80" | "<=200" | ">200";
        outcome: "delta" | "reset" | "page";
        resetReason?: ChatHistoryResetReason;
      };
    }
  | {
      phase: "handler";
      outcome: "returned" | "threw";
      durationMs: number;
      admissionMs: number;
      heapDeltaBytes?: number;
      /** chat.history only: what was sent before the handler returned. */
      reply?: { type: "delta" | "reset" | "page" | "error"; bytes?: number };
    }
  | {
      phase: "dispatch";
      outcome: "returned" | "threw" | "rejected" | "cancelled";
      durationMs: number;
      queueWaitMs?: number;
      response: "none" | "sent" | "unavailable" | "suppressed";
    }
);

export type GatewayWsPresenceMode = "delta" | "reset" | "legacy";

export type GatewayWsSessionEventAttribution = {
  reason: string;
  delivery: "subscribed" | "roster";
};

type DiagnosticGatewayWsFields =
  | {
      type: "gateway.ws.event";
      event: string;
      count: number;
      bytes: number;
      wireBytes?: number;
      frameBytes?: Record<string, number>;
      sessionEvent?: GatewayWsSessionEventAttribution;
      presenceMode?: GatewayWsPresenceMode;
    }
  | { type: "gateway.ws.connections"; operators: number };

export type DiagnosticGatewayFields =
  | DiagnosticGatewayRpcFields
  | DiagnosticGatewayWsFields
  | {
      type: "sessions.list.baseline.retired";
      cause:
        | "projection-revision"
        | "config"
        | "identity"
        | "selection-reset"
        | "view-evicted"
        | "history-evicted";
    }
  | {
      type: "sessions.list.retention";
      views: number;
      refs: number;
      estimatedBytes: number;
    }
  | {
      type: "sessions.projection.retention";
      projections: number;
      entries: number;
      estimatedBytes: number;
      truncatedProjections: number;
    }
  | {
      type: "sessions.event.retention";
      entries: number;
      estimatedBytes: number;
    }
  | {
      type: "sessions.event.rows.reset";
      cause: SessionEventRowsResetCause;
      count: number;
    };
