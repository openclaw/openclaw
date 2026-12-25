import type {
  DesktopSource,
  EnvironmentSummary,
  EnvironmentsListResult,
} from "@openclaw/gateway-protocol";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { desktopNodeId } from "./desktop-source.ts";

export function sandboxDesktopSource(
  id: string,
): Extract<DesktopSource, { kind: "sandbox" }> | undefined {
  if (!id.startsWith("sandbox:")) {
    return undefined;
  }
  const target = id.slice("sandbox:".length);
  const separator = target.startsWith("agent:") ? -1 : target.indexOf("/");
  const sessionKey = normalizeOptionalString(target.slice(separator + 1));
  const agentId = separator < 0 ? undefined : normalizeOptionalString(target.slice(0, separator));
  return sessionKey && (separator < 0 || agentId)
    ? { kind: "sandbox", sessionKey, ...(agentId ? { agentId } : {}) }
    : undefined;
}

export type DesktopTargetResolution = {
  target: EnvironmentSummary | string | null | undefined;
  /** Finds the browser to offer beside the target. Docker can be slow, so the target never waits. */
  findSandboxBrowser?: () => Promise<EnvironmentSummary | undefined>;
};

export async function requestDesktopEnvironments(
  client: Pick<GatewayBrowserClient, "request">,
  sessionTarget: string | null | undefined,
): Promise<EnvironmentSummary[]> {
  if (sessionTarget === null) {
    return [];
  }
  if (sessionTarget !== undefined) {
    if (sessionTarget.startsWith("sandbox:")) {
      return sandboxDesktopSource(sessionTarget)
        ? [
            {
              id: sessionTarget,
              type: "local",
              label: t("desktop.sandboxBrowser"),
              status: "available",
              desktop: true,
            },
          ]
        : [];
    }
    try {
      return [
        await client.request<EnvironmentSummary>("environments.status", {
          environmentId: sessionTarget,
        }),
      ];
    } catch (error) {
      if (
        error instanceof GatewayRequestError &&
        error.code === "INVALID_REQUEST" &&
        error.message === "unknown environmentId"
      ) {
        return [];
      }
      throw error;
    }
  }
  return (await client.request<EnvironmentsListResult>("environments.list", {})).environments;
}

export async function loadDesktopEnvironments(
  client: Pick<GatewayBrowserClient, "request">,
  options: {
    resolution: Promise<DesktopTargetResolution>;
    isCurrent: () => boolean;
    recoverToPicker: boolean;
  },
): Promise<
  | {
      environments: EnvironmentSummary[];
      selectedSource: string | undefined;
      pendingSource?: string;
      hostSetup?: EnvironmentSummary;
      findSandboxBrowser?: DesktopTargetResolution["findSandboxBrowser"];
    }
  | undefined
> {
  const { target: source, findSandboxBrowser } = await options.resolution;
  if (!options.isCurrent()) {
    return undefined;
  }
  const selectedTarget = source && typeof source === "object" ? source.id : source;
  let environments =
    source && typeof source === "object"
      ? [source]
      : await requestDesktopEnvironments(client, source);
  if (!options.isCurrent()) {
    return undefined;
  }
  const selectedEnvironment = environments.find((environment) => environment.id === selectedTarget);
  if (selectedEnvironment?.status === "starting") {
    return {
      environments: [selectedEnvironment],
      selectedSource: undefined,
      pendingSource: selectedEnvironment.id,
    };
  }
  if (
    selectedEnvironment?.status === "error" ||
    (!options.recoverToPicker && selectedEnvironment && selectedEnvironment.status !== "available")
  ) {
    throw new Error(selectedEnvironment.worker?.error ?? t("desktop.sourceUnavailable"));
  }
  if (
    options.recoverToPicker &&
    selectedTarget !== undefined &&
    !environments.some((environment) => environment.id === selectedTarget && environment.desktop)
  ) {
    environments = await requestDesktopEnvironments(client, undefined);
    if (!options.isCurrent()) {
      return undefined;
    }
  }
  const selectedSource = environments.find(
    (environment) =>
      environment.id === selectedTarget &&
      environment.status === "available" &&
      environment.desktop === true,
  )?.id;
  let hostSetup: EnvironmentSummary | undefined;
  if (
    selectedTarget === "gateway" &&
    selectedSource === undefined &&
    selectedEnvironment?.status === "available"
  ) {
    const listed = await client
      .request<EnvironmentsListResult>("environments.list", { includeDesktopSetup: true })
      .catch(() => undefined);
    if (!options.isCurrent()) {
      return undefined;
    }
    hostSetup = listed?.environments.find(
      (environment) => environment.id === "gateway" && environment.desktopSetup,
    );
  }
  return {
    selectedSource,
    environments: environments.filter((environment) => environment.desktop === true),
    ...(hostSetup ? { hostSetup } : {}),
    ...(findSandboxBrowser ? { findSandboxBrowser } : {}),
  };
}

export function desktopSourceForEnvironment(
  environment: Pick<EnvironmentSummary, "id">,
): DesktopSource {
  if (environment.id === "gateway") {
    return { kind: "host" };
  }
  const sandbox = sandboxDesktopSource(environment.id);
  if (sandbox) {
    return sandbox;
  }
  const nodeId = desktopNodeId(environment.id);
  return nodeId ? { kind: "node", nodeId } : { kind: "environment", environmentId: environment.id };
}
