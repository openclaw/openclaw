import { existsSync, readFileSync, statSync } from "node:fs";
import { formatCliCommand } from "../cli/command-format.js";
import { formatErrorMessage } from "../infra/errors.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
import { GatewayServiceAuthorityError } from "./service-update-authority.js";
import { resolveSystemdUserTransport } from "./systemd-user-transport.js";

type ContainerHost = {
  tool: "distrobox" | "Toolbx";
  name: string | undefined;
};

const PODMAN_CONTAINER_ENV = "/run/.containerenv";
const DISTROBOX_PROFILE = "/etc/profile.d/distrobox_profile.sh";
const HOST_ROOT = "/run/host";
export const CONTAINER_SERVICE_DOCS_URL =
  "https://docs.openclaw.ai/cli/gateway/service#inside-distrobox-or-toolbx";

function readToolboxName(): string | undefined {
  try {
    return /^name="([^"\n]*)"$/m.exec(readFileSync(PODMAN_CONTAINER_ENV, "utf8"))?.[1]?.trim();
  } catch {
    return undefined;
  }
}

function fileIdentity(file: string): string | undefined {
  try {
    const stat = statSync(file);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

function endpointSocket(entry: string): string | undefined {
  const socket = /^unix:(?:[^,]*,)*path=([^,]+)/.exec(entry)?.[1];
  if (!socket) {
    return undefined;
  }
  try {
    return decodeURIComponent(socket);
  } catch {
    return socket;
  }
}

export function assertInspectionFallbackAllowed(error: unknown) {
  if (error instanceof GatewayServiceAuthorityError) {
    throw error;
  }
  assertServiceInspectionFallbackAllowed(error);
}

async function probeTransport(env: NodeJS.ProcessEnv) {
  try {
    return await resolveSystemdUserTransport(env);
  } catch (error) {
    assertInspectionFallbackAllowed(error);
    return undefined;
  }
}

async function answeringEndpoint(env: NodeJS.ProcessEnv, address: string) {
  const entries = address.split(";").filter(Boolean);
  if (entries.length < 2) {
    return entries[0];
  }
  for (const entry of entries) {
    const single = await probeTransport({
      ...env,
      DBUS_SESSION_BUS_ADDRESS: entry === entry.trim() ? entry : `;${entry};`,
    });
    if (single?.kind === "session-bus") {
      return entry;
    }
  }
  return undefined;
}

async function reachesHostUserManager(env: NodeJS.ProcessEnv): Promise<boolean> {
  const transport = await probeTransport(env);
  if (!transport || transport.kind === "machine") {
    return false;
  }
  const managerSockets = (dir: string) =>
    dir.startsWith("/") ? [`${dir}/bus`, `${dir}/systemd/private`] : [];
  const hostRoutes = new Set(
    [transport.runtimeDir, `/run/user/${process.geteuid?.()}`]
      .flatMap(managerSockets)
      .map((socket) => fileIdentity(`${HOST_ROOT}${socket}`))
      .filter((identity) => identity !== undefined),
  );
  const endpoint = await answeringEndpoint(env, transport.address);
  const socket = endpoint === undefined ? undefined : endpointSocket(endpoint);
  return socket !== undefined && hostRoutes.has(fileIdentity(socket) ?? "");
}

export function detectServiceContainer(env: NodeJS.ProcessEnv): ContainerHost | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const enterPath = env.DISTROBOX_ENTER_PATH?.trim();
  const containerId = env.CONTAINER_ID?.trim();
  if (containerId && (enterPath?.startsWith("/") || existsSync(DISTROBOX_PROFILE))) {
    return { tool: "distrobox", name: containerId };
  }
  if (existsSync("/run/.toolbxenv") || existsSync("/run/.toolboxenv")) {
    return { tool: "Toolbx", name: readToolboxName() };
  }
  return undefined;
}

export type ContainerHostServiceBlock = { message: string; hints: string[] };

export async function resolveContainerHostServiceBlock(params: {
  service: "gateway" | "node";
  wrapperPath?: string;
  env?: NodeJS.ProcessEnv;
  isInstalled?: () => Promise<boolean>;
}): Promise<ContainerHostServiceBlock | undefined> {
  if (params.wrapperPath?.trim()) {
    return undefined;
  }
  const env = params.env ?? process.env;
  const host = detectServiceContainer(env);
  if (!host) {
    return undefined;
  }
  const noun = params.service === "gateway" ? "Gateway" : "Node";
  const container = `the ${host.tool} container${host.name ? ` "${host.name}"` : ""}`;
  const runHint =
    params.service === "gateway"
      ? `Run the Gateway in the container instead: ${formatCliCommand("openclaw gateway run", env)}`
      : `Run the node in the container instead, with the same Gateway connection options: ${formatCliCommand("openclaw node run", env)}`;
  const docsHint = `See ${CONTAINER_SERVICE_DOCS_URL}`;
  let installed: boolean | undefined;
  let inspectionFailure: { error: unknown } | undefined;
  try {
    installed = await params.isInstalled?.();
  } catch (error) {
    assertInspectionFallbackAllowed(error);
    inspectionFailure = { error };
  }
  if (installed || !(await reachesHostUserManager(env))) {
    return undefined;
  }
  if (inspectionFailure) {
    return {
      message:
        `${noun} install skipped: OpenClaw is running inside ${container}, which shares the host's systemd user manager, ` +
        `and couldn't check whether a ${noun} service is already installed.`,
      hints: [`Details: ${formatErrorMessage(inspectionFailure.error)}`, runHint, docsHint],
    };
  }
  return {
    message:
      `${noun} install blocked: OpenClaw is running inside ${container}. ` +
      "This container shares the host's systemd user manager, so the service would run on the host, outside the container.",
    hints: [
      runHint,
      "To run it as a service, install OpenClaw on the host and install the service there.",
      docsHint,
    ],
  };
}
