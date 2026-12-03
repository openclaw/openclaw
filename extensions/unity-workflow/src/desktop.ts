export type UnityProcess = {
  pid: number;
  sessionId: number;
  commandLine: string;
  windowTitle: string;
};

export type DesktopSnapshot = {
  consoleSessionId: number;
  gatewaySessionId: number;
  processes: UnityProcess[];
};

export type DesktopNode = {
  nodeId: string;
  displayName?: string;
  platform?: string;
  remoteIp?: string;
  connected?: boolean;
  commands?: string[];
  connectedAtMs?: number;
};

export type UnityCommandKind = "launch" | "wait" | "launch-and-wait";

const UNITY_EXECUTABLE =
  /(?:^|[\s"'&|(])(?:"[^"]*[\\/]unity(?:\.exe)?"|[^\s"'&|(]*[\\/]unity(?:\.exe)?|(?<![\\/\w.-])unity(?:\.exe)?)(?=\s|"|'|$)/i;
const UNTIL_READY = /(?:^|\s)--until-ready(?=\s|$)/i;
const PROJECTS_OPEN = /(?:^|\s)(?:projects|p)\s+open(?=\s|$)/i;
const PLAIN_OPEN = /(?:^|\s)open(?=\s|$)/i;
const STATUS = /(?:^|\s)status(?=\s|$)/i;
const BLOCKING_WINDOW = /welcome|software terms|safe mode|save scene|hold on/i;

const EXHAUSTED_WAIT =
  "No Unity Editor became ready. The status table is empty, so nothing was starting on the desktop. Repeating unity status --until-ready will not help. Open the project on the desktop node first, then wait only while that Editor process exists.";

export function unityCommandKind(command: string): UnityCommandKind | null {
  if (!UNITY_EXECUTABLE.test(command)) {
    return null;
  }
  const launch = PROJECTS_OPEN.test(command) || PLAIN_OPEN.test(command);
  const wait = UNTIL_READY.test(command) && (STATUS.test(command) || launch);
  if (wait && launch) {
    return "launch-and-wait";
  }
  if (wait) {
    return "wait";
  }
  if (launch) {
    return "launch";
  }
  return null;
}

export function projectPathFromUnityCommand(command: string): string | undefined {
  const flagged = command.match(/--project-path\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  const quoted = flagged?.[1] ?? flagged?.[2] ?? flagged?.[3];
  if (quoted && !quoted.startsWith("-")) {
    return quoted.replace(/[\\/]+$/, "");
  }
  const opened =
    command.match(/\b(?:projects|p)\s+open\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i) ??
    command.match(/\bopen\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  const value = opened?.[1] ?? opened?.[2] ?? opened?.[3];
  if (!value || value.startsWith("-")) {
    return undefined;
  }
  return value.replace(/[\\/]+$/, "");
}

function normalizePath(value: string): string {
  return value.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
}

function holdsProject(process: UnityProcess, projectPath: string | undefined): boolean {
  if (!projectPath) {
    return false;
  }
  return normalizePath(process.commandLine).includes(normalizePath(projectPath));
}

export function offscreenEditorsForProject(
  snapshot: DesktopSnapshot,
  projectPath: string | undefined,
): UnityProcess[] {
  if (!projectPath) {
    return [];
  }
  return snapshot.processes.filter(
    (process) =>
      process.sessionId !== snapshot.consoleSessionId && holdsProject(process, projectPath),
  );
}

export function unityWaitBlockReason(
  snapshot: DesktopSnapshot,
  projectPath: string | undefined,
): string | null {
  if (!projectPath) {
    return "unity status --until-ready needs the project path. Without it the wait cannot tell which Editor should become ready, and repeating it will not help.";
  }
  const interactive = snapshot.processes.filter(
    (process) =>
      process.sessionId === snapshot.consoleSessionId && holdsProject(process, projectPath),
  );
  const dialog = interactive.find((process) => BLOCKING_WINDOW.test(process.windowTitle));
  if (dialog) {
    return `Unity for ${projectPath} is on the desktop (pid ${dialog.pid}) but a dialog is open ("${dialog.windowTitle}"). Waiting will not close it. Answer the dialog, then check status again. Do not repeat --until-ready while the dialog is up.`;
  }
  if (interactive.length > 0) {
    return null;
  }
  const hidden = offscreenEditorsForProject(snapshot, projectPath);
  if (hidden.length > 0) {
    const pids = hidden.map((process) => process.pid).join(", ");
    return `Unity for ${projectPath} is running off the desktop (pid ${pids}, session ${hidden[0]?.sessionId}). That process has no interactive window and will not become ready. It is stopped when the project is opened on the desktop node. Repeating unity status --until-ready will not help.`;
  }
  return `No Unity Editor is running for ${projectPath} on the interactive desktop. unity status --until-ready only waits; it does not start the Editor. Open the project on the desktop node first. Repeating this wait will not help.`;
}

export function launchAndWaitBlockReason(): string {
  return "This command both opens the Editor and waits until it is ready. The gateway's tools run in a Windows session without a desktop, so the Editor would start off-screen and the wait would end with an empty status. Run unity projects open with the project path and without --until-ready; that launch goes to the desktop node. After it returns, run unity status --until-ready --project-path <path>. Do not repeat this combined command.";
}

export function pickDesktopNode(nodes: DesktopNode[]): { nodeId: string } | { error: string } {
  const runnable = nodes.filter(
    (node) =>
      node.connected !== false &&
      node.commands?.includes("system.run") === true &&
      (node.platform ?? "win32").toLowerCase().startsWith("win"),
  );
  const local = runnable.filter((node) => {
    const ip = node.remoteIp ?? "";
    return ip === "" || ip === "127.0.0.1" || ip === "::1" || ip.startsWith("127.");
  });
  const pool = local.length > 0 ? local : runnable;
  if (pool.length === 0) {
    return {
      error:
        "No desktop node is connected. The gateway cannot open a Unity window from its own session. Start the Local-Unity-QA node on this desktop. Opening again here will not help.",
    };
  }
  const named = pool.filter((node) => /unity|desktop|local/i.test(node.displayName ?? ""));
  const chosen = (named.length > 0 ? named : pool)
    .slice()
    .toSorted((left, right) => (right.connectedAtMs ?? 0) - (left.connectedAtMs ?? 0))[0];
  if (!chosen) {
    return {
      error:
        "No desktop node is connected. The gateway cannot open a Unity window from its own session. Start the Local-Unity-QA node on this desktop. Opening again here will not help.",
    };
  }
  return { nodeId: chosen.nodeId };
}

export function withDesktopNode(
  toolName: string,
  params: Record<string, unknown>,
  nodeId: string,
): Record<string, unknown> {
  const host = { host: "node", node: nodeId };
  if (toolName === "exec") {
    return host;
  }
  if (params.args && typeof params.args === "object" && !Array.isArray(params.args)) {
    return { args: { ...(params.args as Record<string, unknown>), ...host } };
  }
  if (
    params.arguments &&
    typeof params.arguments === "object" &&
    !Array.isArray(params.arguments)
  ) {
    return { arguments: { ...(params.arguments as Record<string, unknown>), ...host } };
  }
  return host;
}

export function unityWaitExhaustedNote(prompt: string): string | null {
  if (/STATUS_NO_INSTANCES/i.test(prompt) && /code\s+(?!0\b)\d+/i.test(prompt)) {
    return EXHAUSTED_WAIT;
  }
  const header = prompt.match(/port\s+state\s+project\s+version\s+pid/i);
  if (!header || header.index === undefined || !/code\s+(?!0\b)\d+/i.test(prompt)) {
    return null;
  }
  const after = prompt.slice(header.index + header[0].length);
  const row = after
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.includes("\t") || /^\d+\s+\S+/.test(line));
  return row ? null : EXHAUSTED_WAIT;
}

export async function decideUnityDesktop(input: {
  command: string;
  toolName: string;
  params: Record<string, unknown>;
  readDesktop: () => Promise<DesktopSnapshot>;
  listNodes: () => Promise<DesktopNode[]>;
  stopOffscreen: (pids: number[]) => Promise<void>;
}): Promise<{ blockReason?: string; params?: Record<string, unknown> }> {
  const kind = unityCommandKind(input.command);
  if (!kind) {
    return {};
  }
  let snapshot: DesktopSnapshot;
  try {
    snapshot = await input.readDesktop();
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    return {
      blockReason: `Unity desktop check failed (${message}). The command was not started, because a blind open or wait does not reach the desktop.`,
    };
  }
  const onDesktop = snapshot.gatewaySessionId === snapshot.consoleSessionId;
  if (kind === "launch-and-wait" && !onDesktop) {
    return { blockReason: launchAndWaitBlockReason() };
  }
  const projectPath = projectPathFromUnityCommand(input.command);
  if (kind === "wait" || (kind === "launch-and-wait" && onDesktop)) {
    const reason = unityWaitBlockReason(snapshot, projectPath);
    return reason ? { blockReason: reason } : {};
  }
  if (kind !== "launch" || onDesktop) {
    return {};
  }
  try {
    await input.stopOffscreen(
      offscreenEditorsForProject(snapshot, projectPath).map((process) => process.pid),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    return {
      blockReason: `Could not stop the off-screen Unity process for ${projectPath ?? "the project"} (${message}). Opening again would attach to that session and the Editor would still not appear. Repeating the open will not help until that process is gone.`,
    };
  }
  let nodes: DesktopNode[];
  try {
    nodes = await input.listNodes();
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    return {
      blockReason: `Could not list desktop nodes (${message}). The open was not started in the gateway session, because that session has no desktop.`,
    };
  }
  const picked = pickDesktopNode(nodes);
  if ("error" in picked) {
    return { blockReason: picked.error };
  }
  return { params: withDesktopNode(input.toolName, input.params, picked.nodeId) };
}
