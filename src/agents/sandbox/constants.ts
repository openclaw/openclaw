import path from "node:path";
import { CHANNEL_IDS } from "../../channels/ids.js";
import { STATE_DIR } from "../../config/paths.js";
import { AUTOMATIONS_TOOL_NAME } from "../tools/automations-tool-name.js";

export { DEFAULT_SANDBOX_BROWSER_NETWORK } from "./browser-network.js";

export const DEFAULT_SANDBOX_WORKSPACE_ROOT = path.join(STATE_DIR, "sandboxes");

export const DEFAULT_SANDBOX_IMAGE = "openclaw-sandbox:trixie-slim";
export const DEFAULT_SANDBOX_CONTAINER_PREFIX = "openclaw-sbx-";
export const DEFAULT_SANDBOX_WORKDIR = "/workspace";
export const DEFAULT_SANDBOX_IDLE_HOURS = 24;
export const DEFAULT_SANDBOX_MAX_AGE_DAYS = 7;

export const SANDBOX_COMMAND_MAX_BUFFER_BYTES = 100 * 1024 * 1024;

export const WORKSPACE_CONFINED_SANDBOX_TOOLS = new Set([
  "apply_patch",
  "edit",
  "exec",
  "view_image",
  "process",
  "read",
  "session_status",
  "sessions_history",
  "sessions_list",
  "sessions_search",
  "sessions_yield",
  "progress_card",
  "web_fetch",
  "web_search",
  "write",
]);

/**
 * Tools that take files from the sandbox or use no files, so they run without the project folder.
 * `exec` waits for that folder itself when it runs on a host.
 */
export const TOOLS_WITHOUT_PROJECT_FOLDER: ReadonlySet<string> = new Set([
  ...WORKSPACE_CONFINED_SANDBOX_TOOLS,
  "ls",
  "message",
  "subagents",
  "agents_list",
  "agents_wait",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "sessions_yield",
  "session_status",
  "conversations_list",
  "suggest_task",
  "dismiss_task",
  "get_goal",
  "create_goal",
  "update_goal",
  "progress_card",
  "ask_user",
  "web_search",
  "web_fetch",
]);

export const DEFAULT_TOOL_ALLOW = [
  "exec",
  "process",
  "read",
  "ls",
  "write",
  "edit",
  "apply_patch",
  "view_image",
  "github_read",
  "github_search",
  "github_publish",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "sessions_send",
  "sessions_spawn",
  "session_project",
  "sessions_yield",
  "subagents",
  "session_status",
  "get_goal",
  "create_goal",
  "update_goal",
] as const;

export const DEFAULT_TOOL_DENY = [
  "browser",
  "canvas",
  "computer",
  "mobile_ui",
  "nodes",
  AUTOMATIONS_TOOL_NAME,
  "gateway",
  ...CHANNEL_IDS,
] as const;

export const DEFAULT_SANDBOX_BROWSER_IMAGE = "openclaw-sandbox-browser:trixie-slim";
export const DEFAULT_SANDBOX_COMMON_IMAGE = "openclaw-sandbox-common:trixie-slim";
export const SANDBOX_BROWSER_SECURITY_HASH_EPOCH = "2026-05-12-cdp-relay-auth";
export const SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH = "2026-05-12-cdp-relay-auth";

export const SANDBOX_DOCKER_CREATE_ARGS_EPOCH = "2026-11-09-bounded-tmpfs";

export const DEFAULT_SANDBOX_BROWSER_PREFIX = "openclaw-sbx-browser-";
export const DEFAULT_SANDBOX_BROWSER_CDP_PORT = 9222;
export const DEFAULT_SANDBOX_BROWSER_VNC_PORT = 5900;
export const DEFAULT_SANDBOX_BROWSER_NOVNC_PORT = 6080;
export const DEFAULT_SANDBOX_BROWSER_AUTOSTART_TIMEOUT_MS = 12_000;

export const SANDBOX_AGENT_WORKSPACE_MOUNT = "/agent";
export const SANDBOX_GITHUB_CONFIG_DIR = "/openclaw/github";

export const SANDBOX_STATE_DIR = path.join(STATE_DIR, "sandbox");
export const SANDBOX_REGISTRY_PATH = path.join(SANDBOX_STATE_DIR, "containers.json");
export const SANDBOX_BROWSER_REGISTRY_PATH = path.join(SANDBOX_STATE_DIR, "browsers.json");
export const SANDBOX_CONTAINERS_DIR = path.join(SANDBOX_STATE_DIR, "containers");
export const SANDBOX_BROWSERS_DIR = path.join(SANDBOX_STATE_DIR, "browsers");
