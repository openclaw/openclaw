import { existsSync, readFileSync, statSync } from "node:fs";
import { formatCliCommand } from "../cli/command-format.js";

type ContainerHost = {
  tool: "distrobox" | "Toolbx";
  name: string;
  enter: string[];
};

const PODMAN_CONTAINER_ENV = "/run/.containerenv";
const TOOLBOX_ENV = "/run/.toolboxenv";
const HOST_ROOT = "/run/host";

function readToolboxName(): string | undefined {
  if (!existsSync(TOOLBOX_ENV)) {
    return undefined;
  }
  try {
    return /^name="([^"\n]*)"$/m.exec(readFileSync(PODMAN_CONTAINER_ENV, "utf8"))?.[1]?.trim();
  } catch {
    return undefined;
  }
}

function sharesHostUserRuntime(env: NodeJS.ProcessEnv): boolean {
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (!runtimeDir?.startsWith("/")) {
    return false;
  }
  try {
    const inside = statSync(runtimeDir);
    const host = statSync(`${HOST_ROOT}${runtimeDir}`);
    return inside.dev === host.dev && inside.ino === host.ino;
  } catch {
    return false;
  }
}

function resolveContainerHost(env: NodeJS.ProcessEnv): ContainerHost | null {
  const enterPath = env.DISTROBOX_ENTER_PATH?.trim();
  const containerId = env.CONTAINER_ID?.trim();
  const toolboxPath = env.TOOLBOX_PATH?.trim();
  let host: ContainerHost | null = null;
  if (enterPath?.startsWith("/") && containerId) {
    host = { tool: "distrobox", name: containerId, enter: [enterPath, "-n", containerId, "--"] };
  } else if (toolboxPath?.startsWith("/")) {
    const name = readToolboxName();
    host = name
      ? {
          tool: "Toolbx",
          name,
          enter: [toolboxPath, "run", "--container", name, "env", "<variables>"],
        }
      : null;
  }
  return host && sharesHostUserRuntime(env) ? host : null;
}

export function resolveContainerHostServiceBlock(params: {
  service: "gateway" | "node";
  wrapperPath?: string;
  env?: NodeJS.ProcessEnv;
}): { message: string; hints: string[] } | undefined {
  if (process.platform !== "linux" || params.wrapperPath?.trim()) {
    return undefined;
  }
  const env = params.env ?? process.env;
  const host = resolveContainerHost(env);
  if (!host) {
    return undefined;
  }
  const noun = params.service === "gateway" ? "Gateway" : "Node";
  return {
    message:
      `${noun} install blocked: OpenClaw is running inside the ${host.tool} container "${host.name}". ` +
      "This container shares the host's systemd user manager, so the service would run on the host, outside the container. " +
      "Install it with a wrapper that enters the container, or run the install on the host.",
    hints: [
      [
        `Create an executable wrapper in your home folder that runs ${host.enter.join(" ")} <openclaw> "$@".`,
        ...(host.tool === "Toolbx"
          ? [
              "toolbox run drops the service's environment, so <variables> must pass on each OPENCLAW_* variable the wrapper receives.",
            ]
          : []),
        "<openclaw> is the CLI's absolute path inside the container.",
      ].join(" "),
      params.service === "gateway"
        ? `Then run: ${formatCliCommand("openclaw gateway install --wrapper <wrapper>", env)}`
        : `Then run: OPENCLAW_WRAPPER=<wrapper> ${formatCliCommand("openclaw node install", env)}`,
      "See https://docs.openclaw.ai/cli/gateway/service#install-inside-distrobox-or-toolbx",
    ],
  };
}
