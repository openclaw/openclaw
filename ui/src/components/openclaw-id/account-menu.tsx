// Connection-aware OpenClaw ID account menu. Gateway-verified identity owns the
// header; local browser sign-in controls only the loopback onboarding actions.
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { revokeOpenClawIdRefreshToken } from "../../lib/openclaw-id/account-renewal.ts";
import {
  openClawIdAccount,
  signInWithOpenClawId,
  signOutOfOpenClawId,
} from "../../lib/openclaw-id/account.ts";
import { signOutOfRemoteOpenClawId } from "../../lib/openclaw-id/remote-sign-out.ts";
import type {
  OpenClawIdPublication,
  OpenClawIdSignedIn,
  OpenClawIdStatusResult,
} from "../../lib/openclaw-id/types.ts";
import { openClawIdUiError, type OpenClawIdErrorContext } from "../../lib/openclaw-id/ui-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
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
const DEVICES = `${VALUE_PREFIX}devices`;
const SIGN_OUT = `${VALUE_PREFIX}sign-out`;
const COPY_LINK = `${VALUE_PREFIX}copy-link`;
const MOVE_KEYS = `${VALUE_PREFIX}move-keys`;
const PUBLISH_KEYS = `${VALUE_PREFIX}publish-keys`;
const UNLINK = `${VALUE_PREFIX}unlink`;

/** Derives the compact account header without ever displaying an account ID. */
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
    // A personal sign-in already names the person; this browser's OpenClaw ID (verified by
    // the Gateway when it was issued) is shown beside it and grants nothing here.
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
    // Browser storage never supplies the displayed profile; only this RPC does.
    const email = identity?.kind === "local" ? identity.accountEmail : null;
    const name = identity?.kind === "local" ? identity.accountName : null;
    return {
      name: name || email || t("openclawId.accountFallback"),
      detail: email ? `${email} · ${t("openclawId.localOperator")}` : t("openclawId.localOperator"),
    };
  }
  return { name: t("openclawId.localOperator"), detail: t("openclawId.thisComputer") };
}

// One noninteractive status row, aligned with the sidebar's existing icon column.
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

// Make reachable is offered after sign-in to the loopback operator or an admin with a
// verified personal identity; another person on a personal sign-in is told it needs an admin.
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

// Keys this computer cannot use, or newer published keys, each with its fix (local only).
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

// Unlinking signs with this computer's Gateway key over direct loopback; it needs no OpenClaw ID
// sign-in, so it stays reachable when the account session expired, and when only the endpoint key
// is refused. Hidden when the Gateway key is refused. Never offered over the tunnel.
function unlinkEntries(status: OpenClawIdStatusResult): MenuEntry[] {
  const gatewayKeyRefused =
    status.status.state === "keys_refused" && status.status.key !== "endpoint";
  return status.channel === "local_operator" && status.link.linked && !gatewayKeyRefused
    ? [renderSidebarMenuAction(UNLINK, t("openclawId.unlinkFromOpenClawId"), "circleX")]
    : [];
}

function isTunnelMember(status: OpenClawIdStatusResult): boolean {
  return status.channel === "tunnel" && status.connection?.kind === "member" && !status.owner;
}

/**
 * One claw card, followed by its account actions. `publication` is the owner-only
 * publication state (`openclawId.people`), read on this computer; a personal admin's comes
 * with its status.
 */
export function openClawIdMenuEntries(
  status: OpenClawIdStatusResult | null,
  publication?: OpenClawIdPublication | null,
  copied: () => boolean = () => false,
): MenuEntry[] {
  if (!status || status.status.state === "off") {
    return [];
  }
  if (status.channel !== "tunnel" && !openClawIdAccount()) {
    const blocker = !status.accountSignIn
      ? t("openclawId.signInLocalOnly")
      : !status.services.clientId
        ? t("openclawId.signInUnconfigured")
        : undefined;
    return [
      {
        id: SIGN_IN,
        label: t("openclawId.signIn"),
        disabled: Boolean(blocker),
        // Preserve menu-owned selection and keyboard registration, with native button semantics.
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
      ...unlinkEntries(status),
    ];
  }
  const card: MenuEntry[] = [];
  if (status.channel === "tunnel") {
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
  } else {
    const blocker = makeReachableBlocker(status);
    card.push(
      renderSidebarMenuAction(MAKE_REACHABLE, t("openclawId.makeReachable"), "radio", {
        disabled: Boolean(blocker),
        title: blocker,
        details: <Icon name="arrowRight" />,
      }),
    );
  }
  const entries: MenuEntry[] = [
    {
      kind: "group",
      id: "openclaw-id-card",
      class:
        status.channel === "local_operator" &&
        status.link.linked &&
        status.status.state !== "keys_refused"
          ? undefined
          : "sidebar-openclaw-id__card",
      items: card,
    },
  ];
  if (status.channel === "local_operator" && status.link.linked && openClawIdAccount()) {
    entries.push(...keyAttentionEntries(status, publication));
    entries.push(renderSidebarMenuAction(MOVE_KEYS, t("openclawId.moveToNewKeys"), "key"));
    entries.push(...unlinkEntries(status));
  } else if (
    status.remoteAccessSetup === "personal_admin" &&
    status.link.linked &&
    openClawIdAccount()
  ) {
    // Moving to new keys stays on the computer that runs this claw; publishing them does not.
    entries.push(...keyAttentionEntries(status, publication ?? status.publication));
  }
  if (isTunnelMember(status)) {
    entries.push(
      renderSidebarMenuAction(APPROVE_DEVICE, t("openclawId.approveNewDevice"), "plus"),
      renderSidebarMenuAction(DEVICES, t("openclawId.yourDevices"), "monitor"),
    );
  } else if (
    status.owner &&
    status.link.linked &&
    (status.channel === "tunnel" || openClawIdAccount())
  ) {
    entries.push(renderSidebarMenuAction(DEVICES, t("openclawId.yourDevices"), "monitor"));
  }
  return entries;
}

/** Sign-out is the final account action; remote sessions use the loader's actual mechanism. */
export function openClawIdSignOutEntries(status: OpenClawIdStatusResult | null): MenuEntry[] {
  if (!status || status.status.state === "off") {
    return [];
  }
  const available =
    status.channel === "tunnel"
      ? Boolean(navigator.serviceWorker?.controller)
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

// Runs a lazily loaded dialog; a failed load or dialog error shows one toast.
function openDialog(open: () => Promise<unknown>, context: OpenClawIdErrorContext = "open") {
  open().catch((error: unknown) =>
    showToast({
      severity: "error",
      message: openClawIdUiError(error, context).message,
      durationMs: 12_000,
    }),
  );
}

// Opens Make reachable, with the link code taken from the account when signed in. A personal
// admin's setup also links that account to their profile.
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

// After sign-in on an unlinked claw: offer Make reachable (dismissing is "Not now").
function offerMakeReachable(
  client: GatewayBrowserClient,
  status: OpenClawIdStatusResult | null,
  account: string,
) {
  const loaderDomain = status?.services.loaderDomain;
  if (!status || status.link.linked || !loaderDomain || makeReachableBlocker(status)) {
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

// The browser's sign-in, for actions only the operator on this computer may run.
function localSignedIn(status: OpenClawIdStatusResult): OpenClawIdSignedIn | null {
  return status.channel === "local_operator" ? openClawIdAccount() : null;
}

// The browser's sign-in, for actions anyone who may turn on remote access may run.
function setupSignedIn(status: OpenClawIdStatusResult): OpenClawIdSignedIn | null {
  return status.remoteAccessSetup ? openClawIdAccount() : null;
}

/**
 * Runs an OpenClaw ID menu command. Returns false for values it does not own.
 * Call synchronously from the menu selection so the sign-in popup keeps the
 * click's user activation.
 */
export function selectOpenClawIdMenuValue(
  value: string,
  context: {
    status: OpenClawIdStatusResult | null;
    client: GatewayBrowserClient | null | undefined;
    basePath: string;
    onKeysChanged?: () => void;
    onLinkCopied?: () => void;
  },
): boolean {
  if (!value.startsWith(VALUE_PREFIX) || !context.status || context.status.status.state === "off") {
    return false;
  }
  const { client, status } = context;
  if ((value === APPROVE_DEVICE || value === DEVICES) && isTunnelMember(status)) {
    window.location.assign(
      `/_loader/?stay=1&view=${value === APPROVE_DEVICE ? "approve" : "devices"}`,
    );
  } else if (value === DEVICES && client && status?.owner) {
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
          const route = status.accountSignIn;
          await signOutOfOpenClawId(
            client && route
              ? (refreshToken) => revokeOpenClawIdRefreshToken(client, route, refreshToken)
              : undefined,
          );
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
