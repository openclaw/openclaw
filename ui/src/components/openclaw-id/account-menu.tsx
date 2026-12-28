import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { openExternalUrlSafe } from "../../lib/open-external-url.ts";
import {
  openClawIdAccount,
  signInWithOpenClawId,
  signOutOfOpenClawId,
} from "../../lib/openclaw-id/account.ts";
import { usesMembership } from "../../lib/openclaw-id/membership.ts";
import {
  openClawIdLoaderController,
  signOutOfRemoteOpenClawId,
} from "../../lib/openclaw-id/remote-sign-out.ts";
import type {
  OpenClawIdPublication,
  OpenClawIdSignedIn,
  OpenClawIdStatusResult,
} from "../../lib/openclaw-id/types.ts";
import { openClawIdUiError, type OpenClawIdErrorContext } from "../../lib/openclaw-id/ui-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { accessPageHref } from "../../pages/access/access-location.ts";
import { renderSidebarMenuAction } from "../app-sidebar-dropdown.tsx";
import { showConfirmDialog } from "../confirm-dialog.ts";
import { Icon, type IconName } from "../solid/icon.tsx";
import type { MenuEntry } from "../solid/menu.tsx";
import { StrokeIcon } from "../solid/stroke-icon.tsx";
import { clawNameFromHostname } from "./claw-name.ts";

registerEnglishCatalog(registerOpenClawIdEnglish);
const VALUE_PREFIX = "openclaw-id:";
const SIGN_IN = `${VALUE_PREFIX}sign-in`;
const MAKE_REACHABLE = `${VALUE_PREFIX}make-reachable`;
const APPROVE_DEVICE = `${VALUE_PREFIX}approve-device`;
const ENROLL = `${VALUE_PREFIX}enroll`;
const DEVICES = `${VALUE_PREFIX}devices`;
const SIGN_OUT = `${VALUE_PREFIX}sign-out`;
const COPY_LINK = `${VALUE_PREFIX}copy-link`;
const MOVE_KEYS = `${VALUE_PREFIX}move-keys`;
const PUBLISH_KEYS = `${VALUE_PREFIX}publish-keys`;
const RESET = `${VALUE_PREFIX}reset`;
const UNLINK = `${VALUE_PREFIX}unlink`;

export function openClawIdMenuIdentity(status: OpenClawIdStatusResult) {
  const identity = status.connection;
  if (status.channel === "tunnel") {
    if (identity?.kind === "member") {
      const role =
        identity.role === "operator"
          ? t("openclawId.roleOperator")
          : identity.role === "viewer"
            ? t("openclawId.roleViewer")
            : identity.role;
      return {
        name: identity.email || t("openclawId.accountFallback"),
        detail: t("openclawId.memberRoleOnClaw", {
          role,
          claw: status.link.hostname
            ? clawNameFromHostname(status.link.hostname)
            : t("openclawId.thisClaw"),
        }),
      };
    }
    if (identity?.kind !== "owner") {
      return { name: t("openclawId.accountFallback"), detail: t("openclawId.encryptedConnection") };
    }
    const email = identity.accountEmail;
    const name = identity.accountName;
    return {
      name: name || email || t("openclawId.accountFallback"),
      detail: email ? `${email} · ${t("openclawId.ownerRole")}` : t("openclawId.ownerRole"),
    };
  }
  const account = openClawIdAccount();
  if (status.accountSignIn === "device") {
    return account
      ? {
          name: account.name || account.email || t("openclawId.accountFallback"),
          detail: account.email
            ? `${account.email} · ${t("openclawId.menuTitle")}`
            : t("openclawId.menuTitle"),
        }
      : null;
  }
  if (account) {
    const unlinkedV2 = status.protocol?.active === null && status.protocol.offered === "v2";
    const local = identity?.kind === "local" ? identity : null;
    const email = unlinkedV2 ? account.email : local?.accountEmail;
    const name = unlinkedV2 ? account.name : local?.accountName;
    return {
      name: name || email || t("openclawId.accountFallback"),
      detail: email ? `${email} · ${t("openclawId.localOperator")}` : t("openclawId.localOperator"),
    };
  }
  return { name: t("openclawId.localOperator"), detail: t("openclawId.thisComputer") };
}

function statusRow(
  id: string,
  label: string,
  icon: IconName,
  detail?: string | null,
  online?: boolean,
  attention?: boolean,
): MenuEntry {
  return {
    kind: "content",
    id: `openclaw-id-${id}`,
    content: (
      <div
        class="sidebar-openclaw-id__status"
        data-attention={attention ? "true" : undefined}
        role={attention ? "status" : undefined}
      >
        <span
          class="nav-item__icon"
          aria-hidden="true"
          style={{ color: attention ? "var(--warn)" : undefined }}
        >
          <Icon name={icon} />
        </span>
        <span class="sidebar-openclaw-id__lines">
          <span>{label}</span>
          {detail ? <span class="sidebar-openclaw-id__detail">{detail}</span> : undefined}
        </span>
        {online !== undefined ? (
          <span class="sidebar-openclaw-id__pill" data-online={online ? "true" : "false"}>
            {t(online ? "openclawId.online" : "openclawId.offline")}
          </span>
        ) : undefined}
      </div>
    ),
  };
}

function makeReachableBlocker(status: OpenClawIdStatusResult): string | undefined {
  if (!status.remoteAccessSetup) {
    return t(
      status.accountSignIn === "device"
        ? "openclawId.makeReachableAdminOnly"
        : "openclawId.makeReachableLocalOnly",
    );
  }
  return status.services.loaderDomain ? undefined : t("openclawId.needsLoaderDomain");
}

const SETUP_SETTINGS: Record<string, string> = {
  issuerUrl: "openclawId.settingIssuerUrl",
  discoveryUrl: "openclawId.settingDiscoveryUrl",
  loaderDomain: "openclawId.settingLoaderDomain",
  relayUrl: "openclawId.settingRelayUrl",
};

function missingSettings(status: OpenClawIdStatusResult) {
  const names = (status.status.missing ?? []).flatMap((key) => SETUP_SETTINGS[key] ?? []);
  return names.length
    ? t("openclawId.needsSettings", { settings: names.map((name) => t(name)).join(", ") })
    : t("openclawId.needsLoaderDomain");
}

function remoteSetupEntries(status: OpenClawIdStatusResult): MenuEntry[] {
  const offered =
    status.protocol?.active === null &&
    status.protocol.offered === "v2" &&
    !status.link.linked &&
    !status.pendingSetup;
  if (!offered) {
    return [];
  }
  const blocker =
    status.status.state === "unconfigured"
      ? missingSettings(status)
      : ((status.status.state === "failed" ? status.status.reason : undefined) ??
        makeReachableBlocker(status));
  return blocker ? [statusRow("remote-setup", t("openclawId.remoteSetup"), "radio", blocker)] : [];
}

function keyAttentionEntries(
  status: OpenClawIdStatusResult,
  publication: OpenClawIdPublication | null | undefined,
): MenuEntry[] {
  const failed = publication?.state === "failed" ? publication.code : undefined;
  const refused = status.status.state === "keys_refused";
  const warning = refused
    ? "keys-refused"
    : failed === "binding_superseded"
      ? "binding-superseded"
      : failed === "needs_link_code"
        ? "needs-link-code"
        : null;
  if (!warning) {
    return [];
  }
  const label = refused
    ? status.status.reason === "key_mismatch"
      ? "keysMismatch"
      : "keysMissing"
    : failed === "binding_superseded"
      ? "bindingSuperseded"
      : "needsLinkCode";
  const detail = refused ? "keysRefusedDetail" : `${label}Detail`;
  const entries = [
    statusRow(
      warning,
      t(`openclawId.${label}`),
      "alertTriangle",
      t(`openclawId.${detail}`),
      undefined,
      true,
    ),
  ];
  if (warning === "needs-link-code") {
    entries.push(renderSidebarMenuAction(PUBLISH_KEYS, t("openclawId.publishNewKeys"), "radio"));
  }
  return entries;
}

function standbyRow(status: OpenClawIdStatusResult): MenuEntry | null {
  if (status.status.state !== "standby" || (status.link.version === 2 && !status.link.linked)) {
    return null;
  }
  const reason = status.status.reason;
  const label =
    reason === "held_elsewhere"
      ? "standbyHeldElsewhere"
      : reason === "stale"
        ? "standbyStale"
        : reason === "unreachable"
          ? "standbyUnreachable"
          : undefined;
  const quiet = !label;
  return statusRow(
    "standby",
    t(`openclawId.${label ?? "standbyChecking"}`),
    quiet ? "radio" : "alertTriangle",
    t(`openclawId.${label ?? "standbyChecking"}Detail`, {
      hostname: status.status.hostname ?? status.link.hostname ?? t("openclawId.thisClaw"),
    }),
    undefined,
    !quiet,
  );
}

function unlinkEntries(status: OpenClawIdStatusResult): MenuEntry[] {
  if (status.link.version === 2 && !status.link.accountUnlinkUrl) {
    return [];
  }
  const gatewayKeyRefused =
    status.status.state === "keys_refused" && status.status.key !== "endpoint";
  return status.channel === "local_operator" && status.link.linked && !gatewayKeyRefused
    ? [renderSidebarMenuAction(UNLINK, t("openclawId.unlinkFromOpenClawId"), "circleX")]
    : [];
}

function isTunnelMember(status: OpenClawIdStatusResult): boolean {
  return status.channel === "tunnel" && status.connection?.kind === "member" && !status.owner;
}

export function openClawIdMenuEntries(
  status: OpenClawIdStatusResult | null,
  publication?: OpenClawIdPublication | null,
  copied: () => boolean = () => false,
  canManageDevices = false,
): MenuEntry[] {
  if (!status || status.status.state === "off") {
    return [];
  }
  const reset =
    canManageDevices && status.channel === "local_operator"
      ? renderSidebarMenuAction(RESET, t("openclawId.resetRemoteAccess"), "key")
      : null;
  const enrollment =
    canManageDevices && status.channel
      ? [renderSidebarMenuAction(ENROLL, t("openclawId.approveAnotherDevice"), "plus")]
      : [];
  const membershipDevices =
    usesMembership(status.link) &&
    (isTunnelMember(status) ||
      (status.channel === "tunnel" && status.owner) ||
      (status.channel === "local_operator" && canManageDevices))
      ? [renderSidebarMenuAction(DEVICES, t("openclawId.yourDevices"), "monitor")]
      : [];
  const standbyWarning = status.channel === "local_operator" ? standbyRow(status) : null;
  if (status.channel !== "tunnel" && !openClawIdAccount()) {
    const items = remoteSetupEntries(status);
    const setup: MenuEntry[] = items.length
      ? [{ kind: "group", id: "openclaw-id-setup", class: "sidebar-openclaw-id__card", items }]
      : [];
    if (setup.length && !status.accountSignIn) {
      return setup;
    }
    const blocker = !status.accountSignIn
      ? t("openclawId.signInLocalOnly")
      : !status.services.clientId
        ? t("openclawId.signInUnconfigured")
        : undefined;
    return [
      ...setup,
      ...(standbyWarning
        ? [
            {
              kind: "group" as const,
              id: "openclaw-id-standby",
              class: "sidebar-openclaw-id__card",
              items: [standbyWarning],
            },
          ]
        : []),
      {
        id: SIGN_IN,
        label: t("openclawId.signIn"),
        disabled: Boolean(blocker),
        render: (attributes) => (
          <button
            {...attributes}
            type="button"
            role="button"
            class="oc-menu-item sidebar-openclaw-id__card sidebar-openclaw-id__status sidebar-openclaw-id__sign-in"
            aria-description={blocker}
            disabled={attributes["aria-disabled"] === "true"}
          >
            <span class="nav-item__icon" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="m10 17 5-5-5-5M15 12H3M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
              </svg>
            </span>
            <span class="sidebar-openclaw-id__lines">
              <span>{t("openclawId.signIn")}</span>
              {blocker ? <span class="sidebar-openclaw-id__detail">{blocker}</span> : undefined}
            </span>
            {!blocker ? (
              <span class="oc-menu-item__details">
                <Icon name="arrowRight" />
              </span>
            ) : undefined}
          </button>
        ),
      },
      ...enrollment,
      ...membershipDevices,
      ...(reset ? [reset] : []),
      ...unlinkEntries(status),
    ];
  }
  if (reset && !status.link.linked && !standbyWarning) {
    return [...enrollment, reset];
  }
  const card: MenuEntry[] = [];
  if (standbyWarning) {
    card.push(standbyWarning);
  } else if (status.channel === "tunnel") {
    const connection = status.connection;
    const detail =
      connection?.kind === "owner"
        ? t("openclawId.thisDevice", {
            label: connection.deviceLabel || t("openclawId.unnamedDevice"),
          })
        : connection?.kind === "member" && connection.invitedBy
          ? t("openclawId.invitedBy", {
              owner:
                connection.invitedBy.name ||
                connection.invitedBy.email ||
                t("openclawId.accountFallback"),
            })
          : null;
    card.push(statusRow("encrypted", t("openclawId.encryptedConnection"), "lock", detail));
  } else if (status.link.linked && status.link.hostname && openClawIdAccount()) {
    const local = status.channel === "local_operator";
    if (local && status.status.state !== "keys_refused") {
      card.push({
        id: COPY_LINK,
        label: t("openclawId.copyRemoteLink"),
        closeOnSelect: false,
        class: "sidebar-openclaw-id__card sidebar-openclaw-id__linked",
        attributes: {
          "aria-description": status.link.hostname,
          get "data-copied"() {
            return copied() ? "true" : undefined;
          },
        },
        content: (
          <span class="sidebar-openclaw-id__linked-content">
            <span class="nav-item__icon" aria-hidden="true">
              <Icon name="radio" />
            </span>
            <span class="sidebar-openclaw-id__label">{t("openclawId.remoteAccessOn")}</span>
            <span class="sidebar-openclaw-id__trailing">
              <span
                class="sidebar-openclaw-id__pill"
                data-online={status.status.tunnel?.relayOnline === true ? "true" : "false"}
              >
                {t(
                  status.status.tunnel?.relayOnline === true
                    ? "openclawId.online"
                    : "openclawId.offline",
                )}
              </span>
              <span class="sidebar-openclaw-id__copy" aria-hidden="true">
                <span class="sidebar-openclaw-id__copy-a">
                  <Icon name="copy" />
                </span>
                <span class="sidebar-openclaw-id__copy-b">
                  <Icon name="check" />
                </span>
              </span>
            </span>
            <span class="sidebar-openclaw-id__detail">{status.link.hostname}</span>
          </span>
        ),
      });
    } else {
      if (status.status.state !== "keys_refused") {
        card.push(
          statusRow(
            "reachable",
            t("openclawId.remoteAccessOn"),
            "radio",
            status.link.hostname,
            status.status.tunnel?.relayOnline === true,
          ),
        );
      }
      if (local) {
        card.push(renderSidebarMenuAction(COPY_LINK, t("openclawId.copyRemoteLink"), "link"));
      }
    }
  } else if (
    status.protocol?.offered !== "v2" &&
    status.protocol?.active !== "v2" &&
    !status.pendingSetup
  ) {
    const blocker = makeReachableBlocker(status);
    card.push(
      renderSidebarMenuAction(MAKE_REACHABLE, t("openclawId.makeReachable"), "radio", {
        disabled: Boolean(blocker),
        title: blocker,
        details: <Icon name="arrowRight" />,
      }),
    );
  } else {
    card.push(...remoteSetupEntries(status));
  }
  const entries: MenuEntry[] = [
    {
      kind: "group",
      id: "openclaw-id-card",
      class:
        status.channel === "local_operator" &&
        status.link.linked &&
        status.status.state !== "keys_refused" &&
        status.status.state !== "standby"
          ? undefined
          : "sidebar-openclaw-id__card",
      items: card,
    },
    ...enrollment,
  ];
  if (reset || status.link.version === 2) {
    if (reset) {
      entries.push(reset);
    }
    entries.push(...unlinkEntries(status));
  } else if (status.channel === "local_operator" && status.link.linked && openClawIdAccount()) {
    entries.push(...keyAttentionEntries(status, publication));
    entries.push(renderSidebarMenuAction(MOVE_KEYS, t("openclawId.moveToNewKeys"), "key"));
    entries.push(...unlinkEntries(status));
  } else if (
    status.remoteAccessSetup === "personal_admin" &&
    status.link.linked &&
    openClawIdAccount()
  ) {
    entries.push(...keyAttentionEntries(status, publication ?? status.publication));
  }
  if (usesMembership(status.link)) {
    entries.push(...membershipDevices);
  } else if (isTunnelMember(status)) {
    entries.push(
      renderSidebarMenuAction(APPROVE_DEVICE, t("openclawId.approveNewDevice"), "plus"),
      renderSidebarMenuAction(DEVICES, t("openclawId.yourDevices"), "monitor"),
    );
  } else if (
    status.owner &&
    status.link.version !== 2 &&
    status.link.linked &&
    (status.channel === "tunnel" || openClawIdAccount())
  ) {
    entries.push(renderSidebarMenuAction(DEVICES, t("openclawId.yourDevices"), "monitor"));
  }
  return entries;
}

export function openClawIdSignOutEntries(status: OpenClawIdStatusResult | null): MenuEntry[] {
  if (status?.status.state === "off") {
    return [];
  }
  // Without a live status (e.g. reconnecting) only the loader-backed remote
  // sign-out can be offered; it needs no Gateway.
  const available = !status
    ? Boolean(openClawIdLoaderController())
    : status.channel === "tunnel"
      ? Boolean(openClawIdLoaderController())
      : Boolean(status.accountSignIn && openClawIdAccount());
  return available
    ? [
        {
          id: SIGN_OUT,
          label: t("openclawId.signOut"),
          class: "sidebar-customize-menu__item",
          icon: (
            <span class="nav-item__icon" aria-hidden="true">
              <StrokeIcon>
                <path d="m16 17 5-5-5-5M21 12H9M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              </StrokeIcon>
            </span>
          ),
          content: <span class="sidebar-customize-menu__text">{t("openclawId.signOut")}</span>,
        },
      ]
    : [];
}

function openDialog(open: () => Promise<unknown>, context: OpenClawIdErrorContext = "open") {
  open().catch((error: unknown) =>
    showToast({
      severity: "error",
      message: openClawIdUiError(error, context).message,
      durationMs: 12_000,
    }),
  );
}

function startMakeReachable(
  client: GatewayBrowserClient,
  loaderDomain: string,
  status: OpenClawIdStatusResult,
) {
  openDialog(async () =>
    (
      await retryControlUiImport(() => import("./make-reachable-dialog.tsx"))
    ).showMakeReachableDialog({
      client,
      loaderDomain,
      signedIn: openClawIdAccount(),
      linkProfile: status.remoteAccessSetup === "personal_admin",
    }),
  );
}

function offerMakeReachable(
  client: GatewayBrowserClient,
  status: OpenClawIdStatusResult | null,
  account: string,
) {
  const loaderDomain = status?.services.loaderDomain;
  if (
    !status ||
    status.protocol?.offered === "v2" ||
    status.protocol?.active === "v2" ||
    status.pendingSetup ||
    status.link.linked ||
    !loaderDomain ||
    makeReachableBlocker(status)
  ) {
    showToast({ severity: "success", message: t("openclawId.signedIn", { account }) });
    return;
  }
  showToast({
    severity: "info",
    message: t("openclawId.reachOffer", { account }),
    actionLabel: t("openclawId.makeReachable"),
    onAction: () => startMakeReachable(client, loaderDomain, status),
    durationMs: 30_000,
  });
}

function localSignedIn(status: OpenClawIdStatusResult): OpenClawIdSignedIn | null {
  return status.channel === "local_operator" ? openClawIdAccount() : null;
}

function setupSignedIn(status: OpenClawIdStatusResult): OpenClawIdSignedIn | null {
  return status.remoteAccessSetup ? openClawIdAccount() : null;
}

export function selectOpenClawIdMenuValue(
  value: string,
  context: {
    status: OpenClawIdStatusResult | null;
    client: GatewayBrowserClient | null | undefined;
    basePath: string;
    deviceGateway?: ApplicationGateway;
    onKeysChanged?: () => void;
    onLinkCopied?: () => void;
  },
): boolean {
  if (!value.startsWith(VALUE_PREFIX) || context.status?.status.state === "off") {
    return false;
  }
  const { client, status } = context;
  if (!status) {
    // Reconnecting: only loader-backed remote sign-out works without a
    // live Gateway status; re-check the loader at click time.
    if (value === SIGN_OUT && openClawIdLoaderController()) {
      openDialog(signOutOfRemoteOpenClawId, "signOut");
      return true;
    }
    return false;
  }
  if (value === ENROLL && client && context.deviceGateway) {
    const gateway = context.deviceGateway;
    const revision = gateway.connectionRevision;
    openDialog(async () => {
      const { showEnrollmentDialog } = await retryControlUiImport(
        () => import("./enrollment-dialog.tsx"),
      );
      await showEnrollmentDialog({ client, gateway, revision });
    });
  } else if (value === DEVICES && usesMembership(status.link)) {
    window.location.assign(accessPageHref(context.basePath));
  } else if ((value === APPROVE_DEVICE || value === DEVICES) && isTunnelMember(status)) {
    window.location.assign(
      `/_loader/?stay=1&view=${value === APPROVE_DEVICE ? "approve" : "devices"}`,
    );
  } else if (value === DEVICES && client && status.owner && status.link.version !== 2) {
    openDialog(async () =>
      (
        await retryControlUiImport(() => import("./owner-devices-dialog.tsx"))
      ).showOwnerDevicesDialog({ client }),
    );
  } else if (value === COPY_LINK && status?.channel === "local_operator" && status.link.hostname) {
    void copyToClipboard(`https://${status.link.hostname}`).then((copied) => {
      if (copied) {
        context.onLinkCopied?.();
      }
      showToast({
        severity: copied ? "success" : "error",
        message: t(copied ? "openclawId.remoteLinkCopied" : "openclawId.remoteLinkCopyFailed"),
      });
    });
  } else if (value === SIGN_OUT) {
    if (status?.channel === "tunnel") {
      openDialog(signOutOfRemoteOpenClawId, "signOut");
    } else {
      openDialog(async () => {
        const confirmed = await showConfirmDialog({
          title: t("openclawId.signOut"),
          message: t("openclawId.signOutReachability"),
          confirmLabel: t("openclawId.signOut"),
        });
        if (confirmed) {
          signOutOfOpenClawId();
        }
      }, "signOut");
    }
  } else if (value === SIGN_IN && client && status.accountSignIn === "device") {
    openDialog(
      async () =>
        (
          await retryControlUiImport(() => import("./device-sign-in-dialog.tsx"))
        ).showDeviceSignInDialog({
          client,
          basePath: context.basePath,
        }),
      "signIn",
    );
  } else if (value === SIGN_IN && client && status.accountSignIn === "popup") {
    signInWithOpenClawId({ client, basePath: context.basePath }).then(
      (signedIn) =>
        offerMakeReachable(client, status, signedIn.email ?? t("openclawId.accountFallback")),
      (error: unknown) =>
        showToast({
          severity: "error",
          message: openClawIdUiError(error, "signIn").message,
          durationMs: 12_000,
        }),
    );
  } else if (value === MAKE_REACHABLE && client && status?.services.loaderDomain) {
    startMakeReachable(client, status.services.loaderDomain, status);
  } else if (
    value === RESET &&
    client &&
    status.channel === "local_operator" &&
    context.deviceGateway
  ) {
    const gateway = context.deviceGateway;
    const revision = gateway.connectionRevision;
    openDialog(async () => {
      const { showResetDialog } = await retryControlUiImport(() => import("./reset-dialog.tsx"));
      if (await showResetDialog({ client, gateway, revision })) {
        context.onKeysChanged?.();
      }
    });
  } else if (value === MOVE_KEYS && client && status.link.hostname) {
    const signedIn = localSignedIn(status);
    const hostname = status.link.hostname;
    if (signedIn) {
      openDialog(async () => {
        if (
          await (
            await retryControlUiImport(() => import("./move-keys-dialog.tsx"))
          ).showMoveKeysDialog({ client, signedIn, hostname })
        ) {
          context.onKeysChanged?.();
        }
      });
    }
  } else if (
    value === UNLINK &&
    client &&
    status.channel === "local_operator" &&
    status.link.linked &&
    status.link.hostname
  ) {
    if (status.link.version === 2) {
      if (status.link.accountUnlinkUrl) {
        openExternalUrlSafe(status.link.accountUnlinkUrl);
      }
      return true;
    }
    const hostname = status.link.hostname;
    openDialog(async () => {
      if (
        await (
          await retryControlUiImport(() => import("./unlink-dialog.tsx"))
        ).showUnlinkDialog({ client, hostname })
      ) {
        context.onKeysChanged?.();
      }
    });
  } else if (value === PUBLISH_KEYS && client) {
    const signedIn = setupSignedIn(status);
    if (signedIn) {
      openDialog(async () => {
        const { publishWithLinkCode } = await retryControlUiImport(
          () => import("../../lib/openclaw-id/rebind.ts"),
        );
        const { publication } = await publishWithLinkCode(client, signedIn);
        if (publication?.state === "failed") {
          throw Object.assign(new Error("OpenClaw ID publication failed"), publication);
        }
        context.onKeysChanged?.();
        showToast({ severity: "success", message: t("openclawId.newKeysPublished") });
      }, "linkCode");
    }
  }
  return true;
}
