import { existsSync, readFileSync } from "node:fs";
import { formatCliCommand } from "../cli/command-format.js";

type ContainerHost = {
  tool: "distrobox" | "Toolbx";
  name: string;
  enter: string[];
};

const PODMAN_CONTAINER_ENV = "/run/.containerenv";
const TOOLBOX_ENV = "/run/.toolboxenv";

function resolveContainerHost(env: NodeJS.ProcessEnv): ContainerHost | null {
  if (!existsSync(PODMAN_CONTAINER_ENV)) {
    return null;
  }
  const enterPath = env.DISTROBOX_ENTER_PATH?.trim();
  const containerId = env.CONTAINER_ID?.trim();
  if (enterPath?.startsWith("/") && containerId) {
    return {
      tool: "distrobox",
      name: containerId,
      enter: [enterPath, "-n", containerId, "--"],
    };
  }
  const toolboxPath = env.TOOLBOX_PATH?.trim();
  if (!toolboxPath?.startsWith("/") || !existsSync(TOOLBOX_ENV)) {
    return null;
  }
  let containerEnv: string;
  try {
    containerEnv = readFileSync(PODMAN_CONTAINER_ENV, "utf8");
  } catch {
    return null;
  }
  const name = /^name="([^"\n]*)"$/m.exec(containerEnv)?.[1]?.trim();
  return name ? { tool: "Toolbx", name, enter: [toolboxPath, "run", "--container", name] } : null;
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
      `Create an executable wrapper in your home folder that runs ${host.enter.join(" ")} <openclaw> "$@" when the host starts it, where <openclaw> is the CLI's absolute path inside the container.`,
      params.service === "gateway"
        ? `Then run: ${formatCliCommand("openclaw gateway install --wrapper <wrapper>", env)}`
        : `Then run: OPENCLAW_WRAPPER=<wrapper> ${formatCliCommand("openclaw node install", env)}`,
      "See https://docs.openclaw.ai/platforms/linux#distrobox-and-toolbx",
    ],
  };
}
