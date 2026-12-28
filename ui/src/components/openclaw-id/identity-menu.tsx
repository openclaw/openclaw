import { createMemo, createSignal, onSettled, refresh } from "solid-js";
import type { GatewayEventListener } from "../../api/gateway.ts";
import { usesMembership } from "../../lib/openclaw-id/membership.ts";
import type {
  OpenClawIdPeopleLink,
  OpenClawIdPublication,
  OpenClawIdStatusResult,
} from "../../lib/openclaw-id/types.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { renderSidebarMenuAction } from "../app-sidebar-dropdown.tsx";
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
import { remoteSetupAction } from "./remote-setup-banner.tsx";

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
  const deviceCapability = createMemo(() => {
    const owner = connection();
    const current = status();
    if (
      !owner ||
      !current?.channel ||
      current.link.rootPub ||
      (current.link.version === 2 && !current.link.linked) ||
      current.status.state === "off"
    ) {
      return null;
    }
    return createMemo(
      () =>
        current.channel === "local_operator"
          ? owner.client.request<{ state: string }>("openclawId.reset", { action: "status" }).then(
              (result) => Boolean(result.state),
              () => false,
            )
          : owner.client.request<{ pending: unknown }>("openclawId.enrollment.pending", {}).then(
              (result) => result.pending !== undefined,
              () => false,
            ),
      { loadingValue: false },
    );
  });
  const canManageDevices = () => deviceCapability()?.() ?? false;
  const publication = createMemo(() => {
    const owner = connection();
    const current = status();
    if (!owner || current?.channel !== "local_operator") {
      return null;
    }
    if (current.link.version === 2) {
      const refreshLink: GatewayEventListener = ({ event }) => {
        if (event === "openclawId.people.changed") {
          void refresh(status);
        }
      };
      onSettled(() => context.gateway.subscribeEvents(refreshLink));
      return null;
    }
    if (!current.owner || !current.link.linked || usesMembership(current.link)) {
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
    if (current?.status.state === "off") {
      return undefined;
    }
    if (!current) {
      // Reconnecting: Gateway-dependent entries stay hidden, but loader-backed
      // remote sign-out needs no Gateway and stays available.
      const signOut = openClawIdSignOutEntries(null);
      if (!signOut.length) {
        return undefined;
      }
      return {
        identity: null,
        entries: [],
        signOut,
        onSelect: (value: string) =>
          selectOpenClawIdMenuValue(value, {
            status: null,
            client: context.gateway.snapshot.client,
            basePath: props.basePath,
          }),
      };
    }
    const setup = remoteSetupAction(context.gateway);
    return {
      identity: openClawIdMenuIdentity(current),
      entries: [
        ...(setup
          ? [renderSidebarMenuAction("openclaw-id:remote-setup", setup.label, "radio")]
          : []),
        ...openClawIdMenuEntries(current, publication()?.(), copied, canManageDevices()),
      ],
      signOut: openClawIdSignOutEntries(current),
      onSelect: (value: string) =>
        value === "openclaw-id:remote-setup"
          ? (void setup?.open(), true)
          : selectOpenClawIdMenuValue(value, {
              status: status(),
              deviceGateway: canManageDevices() ? context.gateway : undefined,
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
