import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "./tool-catalog.js";

export const TOOL_SEARCH_RAW_TOOL_NAME = "tool_search";
export const TOOL_DESCRIBE_RAW_TOOL_NAME = "tool_describe";
export { TOOL_CALL_RAW_TOOL_NAME } from "./tool-catalog.js";
export const MAX_TOOL_SEARCH_RESULTS = 50;
export const MAX_TOOL_SEARCH_BATCH_QUERIES = 16;
export const MAX_TOOL_SEARCH_BATCH_QUERY_GRAPHEMES = 512;
export const MAX_TOOL_SEARCH_BATCH_QUERY_BYTES = 512;
export const MAX_TOOL_SEARCH_BATCH_RESPONSE_CHARS = 4_000;

export const TOOL_SEARCH_CONTROL_TOOL_NAMES = new Set([
  TOOL_SEARCH_RAW_TOOL_NAME,
  TOOL_DESCRIBE_RAW_TOOL_NAME,
  TOOL_CALL_RAW_TOOL_NAME,
]);

export const TOOL_SCHEMA_DIRECTORY_CONTROL_TOOL_NAMES = new Set([
  TOOL_SEARCH_RAW_TOOL_NAME,
  TOOL_DESCRIBE_RAW_TOOL_NAME,
  TOOL_CALL_RAW_TOOL_NAME,
]);

export type ToolSearchMode = "tools" | "directory";
export type ToolSearchRequest =
  | { kind: "single"; search: { query: string; limit: number } }
  | { kind: "batch"; searches: Array<{ query: string; limit: number }> };
export type CatalogSource = "openclaw" | "mcp" | "client";
export type CatalogVisibilityOptions = {
  includeMcp?: boolean;
  allowedIds?: { has(id: string): boolean };
};
type UnknownToolRecoverySurface = "raw-tools" | "catalog";
export type UnknownToolErrorOptions = {
  exactIdOnly?: boolean;
  recoverySurface?: UnknownToolRecoverySurface;
  /**
   * Whether the lookup is for execution (dispatch_action) or schema inspection
   * (tool_describe). When the lookup is for inspection, the recovery hint for
   * action-owner entries points to `tool_describe` for the owning tool's schema
   * instead of giving execution retry advice, so the model does not send
   * state-changing arguments during a schema-only query.
   */
  lookupPurpose?: "execution" | "inspection";
  /**
   * The raw input of the failed call, passed to the bound Automations tool so
   * it can apply its own selector and self-scope rule (`isCurrentJobCall`).
   * Tool Search does not parse `jobId`/`id` itself: the bound tool reuses the
   * same `assertCronSelfRemoveScope` logic its executor applies.
   */
  failedCallInput?: unknown;
};

type ToolSearchPresentation = AgentToolSurfacePresentation["toolSearch"];
type ToolSearchSelector = NonNullable<ToolSearchPresentation["include"]>[number];

export type ToolSearchConfig = Readonly<
  Omit<ToolSearchPresentation, "include" | "exclude"> & {
    include?: readonly Readonly<ToolSearchSelector>[];
    exclude?: readonly Readonly<ToolSearchSelector>[];
  }
>;
