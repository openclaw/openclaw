/**
 * Canonical UTF-8 byte budget for a single `sessions_history` tool response.
 * Shared with the loopback MCP descriptor so Claude Code's
 * `anthropic/maxResultSizeChars` allowance tracks the producer cap without
 * importing the history tool runtime across the lazy MCP schema boundary.
 */
export const SESSIONS_HISTORY_MAX_BYTES = 80 * 1024;
