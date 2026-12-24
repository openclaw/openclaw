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

async function requestDesktopEnvironments(
  client: Pick<GatewayBrowserClient, "request">,
  sessionTarget: string | null | undefined,
): Promise<EnvironmentSummary[]> {
  // An unavailable session target is not the global picker.
  if (sessionTarget === null) {
    return [];
  }
  if (sessionTarget !== undefined) {
    if (sessionTarget.startsWith("sandbox:")) {
      const sandbox = sandboxDesktopSource(sessionTarget);
      if (!sandbox) {
        return [];
      }
      const status = await client.request<{
        sandboxBrowser?: { environment: EnvironmentSummary };
      }>("environments.session.status", {
        sessionKey: sandbox.sessionKey,
        ...(sandbox.agentId ? { agentId: sandbox.agentId } : {}),
        includeSandboxBrowser: true,
      });
      return status.sandboxBrowser ? [status.sandboxBrowser.environment] : [];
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
    target: Promise<EnvironmentSummary | string | null | undefined>;
    isCurrent: () => boolean;
    recoverToPicker: boolean;
  },
): Promise<
  | {
      environments: EnvironmentSummary[];
      selectedSource: string | undefined;
      pendingSource?: string;
      hostSetup?: EnvironmentSummary;
    }
  | undefined
> {
  const source = await options.target;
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
    (selectedEnvironment &&
      selectedEnvironment.status !== "available" &&
      (!options.recoverToPicker || sandboxDesktopSource(selectedEnvironment.id)))
  ) {
    throw new Error(
      selectedEnvironment.worker?.error ??
        selectedEnvironment.desktopSetup?.detail ??
        t("desktop.sourceUnavailable"),
    );
  }
  if (
    options.recoverToPicker &&
    selectedTarget !== undefined &&
    !environments.some((environment) => environment.id === selectedTarget && environment.desktop)
  ) {
    // Only a proven unavailable target enters the document's existing picker recovery.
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
    // Host Desktop is off: ask what setup the host needs; a failed check keeps the generic notice.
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
