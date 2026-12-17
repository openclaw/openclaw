import { createMemo, createSignal, onSettled, refresh } from "solid-js";
import type { GatewayEventListener } from "../../api/gateway.ts";
import type {
  OpenClawIdPeopleLink,
  OpenClawIdPublication,
  OpenClawIdStatusResult,
} from "../../lib/openclaw-id/types.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import {
  renderSidebarIdentityMenu as SidebarIdentityMenu,
  type SidebarIdentityMenuParams,
} from "../app-sidebar-identity-menu.tsx";
import {
  openClawIdMenuEntries,
  openClawIdMenuIdentity,
  openClawIdSignOutEntries,
  selectOpenClawIdMenuValue,
} from "./account-menu.tsx";

export function OpenClawIdIdentityMenu(props: SidebarIdentityMenuParams) {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const connection = createMemo(
    () => {
      const { snapshot, connectionRevision } = gateway.read();
      return snapshot.phase === "connected" && snapshot.client
        ? { client: snapshot.client, revision: connectionRevision }
        : null;
    },
    { equals: (a, b) => a?.client === b?.client && a?.revision === b?.revision },
  );
  const status = createMemo(
    async () =>
      connection()
        ?.client.request<OpenClawIdStatusResult>("openclawId.status", {})
        .catch(() => null) ?? null,
    { loadingValue: null },
  );
  const resetCapability = createMemo(() => {
    const owner = connection();
    const current = status();
    if (
      !owner ||
      current?.channel !== "local_operator" ||
      current.link.rootPub ||
      current.status.state === "off"
    ) {
      return null;
    }
    return createMemo(
      () =>
        owner.client.request<{ state: string }>("openclawId.reset", { action: "status" }).then(
          (result) => Boolean(result.state),
          () => false,
        ),
      { loadingValue: false },
    );
  });
  const canReset = () => resetCapability()?.() ?? false;
  const publication = createMemo(() => {
    const owner = connection();
    const current = status();
    if (!owner || current?.channel !== "local_operator" || !current.owner || !current.link.linked) {
      return null;
    }
    const read = createMemo<OpenClawIdPublication | null>(
      (previous) =>
        owner.client
          .request<{ link: OpenClawIdPeopleLink }>("openclawId.people", {})
          .then(({ link }) => link.publication ?? null)
          .catch(() => previous),
      { loadingValue: null },
    );
    const onGatewayEvent: GatewayEventListener = (event) => {
      if (event.event === "openclawId.people.changed") {
        void refresh(read);
      }
    };
    onSettled(() => context.gateway.subscribeEvents(onGatewayEvent));
    return read;
  });
  const [copied, setCopied] = createSignal(false);
  const resetCopied = createTimeout(() => setCopied(false), 2200);
  const extension = createMemo(() => {
    const current = status();
    if (!current || current.status.state === "off") {
      return undefined;
    }
    return {
      identity: openClawIdMenuIdentity(current),
      entries: openClawIdMenuEntries(current, publication()?.(), copied, canReset()),
      signOut: openClawIdSignOutEntries(current),
      onSelect: (value: string) =>
        selectOpenClawIdMenuValue(value, {
          status: status(),
          resetGateway: canReset() ? context.gateway : undefined,
          client: context.gateway.snapshot.client,
          basePath: props.basePath,
          onLinkCopied: () => {
            setCopied(true);
            resetCopied.schedule();
          },
          onKeysChanged: () => context.sidebarAttention.refreshOpenClawId(),
        }),
    };
  });
  return <SidebarIdentityMenu {...props} extension={extension()} />;
}
