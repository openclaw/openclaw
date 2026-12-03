import { createMemo, Show } from "solid-js";
import type { OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import type { AppSidebarRenderHost } from "../app-sidebar-render.tsx";

/**
 * The Users section's Remote access entry, for owners and members while OpenClaw ID is on.
 * The Gateway decides both; each connection asks again.
 */
export function OpenClawIdAccessNavigation(props: { host: AppSidebarRenderHost }) {
  const gateway = projectGateway(useApplication().gateway);
  const connection = createMemo(
    () => {
      const { snapshot, connectionRevision } = gateway.read();
      return snapshot.phase === "connected" && snapshot.client
        ? { client: snapshot.client, revision: connectionRevision }
        : null;
    },
    { equals: (a, b) => a?.client === b?.client && a?.revision === b?.revision },
  );
  const visible = createMemo(
    async () => {
      const client = connection()?.client;
      if (!client) {
        return false;
      }
      const status = await client
        .request<OpenClawIdStatusResult>("openclawId.status", {})
        .catch(() => null);
      return (
        status !== null &&
        status.status.state !== "off" &&
        (status.owner === true || status.connection?.kind === "member")
      );
    },
    { loadingValue: false },
  );
  return <Show when={visible()}>{props.host.sidebarMenus.renderRoute("access", props.host)}</Show>;
}
