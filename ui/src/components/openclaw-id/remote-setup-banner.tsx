import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { pauseOwnerApprovalNotifications } from "../../lib/openclaw-id/owner-approval-notifications.ts";
import { canSetUpRemoteAccess, type FormerPeople } from "../../lib/openclaw-id/remote-setup.ts";
import type { OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
registerEnglishCatalog(registerOpenClawIdEnglish);
const labels = {
  setup: "openclawId.remoteSetup",
  upgrade: "openclawId.remoteUpgrade",
  resume: "openclawId.remoteResume",
  people: "openclawId.remotePeople",
} as const;
type Mode = keyof typeof labels;
const menus = new WeakMap<
  ApplicationGateway,
  () => { label: string; open: () => Promise<void> } | null
>();
export function remoteSetupAction(gateway: ApplicationGateway) {
  return menus.get(gateway)?.();
}
function remoteSetupMode(status: OpenClawIdStatusResult) {
  if (!canSetUpRemoteAccess(status) || status.status.state === "off") {
    return null;
  }
  if (status.pendingSetup) {
    return "resume";
  }
  if (status.upgrade) {
    return "upgrade";
  }
  if (status.protocol?.active === "v2" && status.link.linked) {
    return "people";
  }
  return !status.link.linked &&
    status.protocol?.active === null &&
    status.protocol.offered === "v2" &&
    status.remoteAccessSetup !== null
    ? "setup"
    : null;
}
function interrupted(hostname: string | undefined, value?: boolean) {
  if (!hostname) {
    return false;
  }
  const key = `openclaw.remoteUpgrade.${hostname}`;
  try {
    const store = getSafeSessionStorage();
    if (value === true) {
      store?.setItem(key, "1");
    }
    if (value === false) {
      store?.removeItem(key);
    }
    return store?.getItem(key) === "1";
  } catch {
    return false;
  }
}
export function RemoteSetupBanner(props: {
  owner: { client: GatewayBrowserClient; revision: number };
}) {
  const { gateway, basePath, navigate } = useApplication();
  const [offer, setOffer] = createSignal<Mode | null>(null);
  let generation = 0;
  let opened = false;
  let disposed = false;
  const current = () =>
    !disposed &&
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === props.owner.client &&
    gateway.connectionRevision === props.owner.revision &&
    readGatewayOperatorAccess(gateway.snapshot).canAdmin;
  const open = async () => {
    if (!current() || opened) {
      return;
    }
    opened = true;
    let resumeNotices: (() => void) | undefined;
    try {
      const { showRemoteSetupDialog } = await retryControlUiImport(
        () => import("./remote-setup-dialog.tsx"),
      );
      if (!current()) {
        return;
      }
      let status: OpenClawIdStatusResult;
      let read: number;
      do {
        read = ++generation;
        status = await props.owner.client.request<OpenClawIdStatusResult>("openclawId.status", {});
        if (!current()) {
          return;
        }
      } while (read !== generation);
      const mode = remoteSetupMode(status);
      if (!mode) {
        return;
      }
      if (mode === "upgrade") {
        resumeNotices = pauseOwnerApprovalNotifications(gateway);
      }
      const hostname = status.upgrade?.hostname ?? status.link.hostname;
      const result = await showRemoteSetupDialog({
        ...props.owner,
        status,
        gateway,
        basePath,
        interrupted: interrupted(hostname),
        attempt: (value) => interrupted(hostname, value),
      });
      if (typeof result === "object" && current()) {
        navigate("access", result);
      }
    } catch {
      if (current()) {
        showToast({ severity: "error", message: t("openclawId.error_setup") });
      }
    } finally {
      resumeNotices?.();
      opened = false;
      if (current()) {
        void load(false);
      }
    }
  };
  const load = async (resume: boolean) => {
    const id = ++generation;
    const { client } = props.owner;
    const valid = () => id === generation && current();
    const status = await client
      .request<OpenClawIdStatusResult>("openclawId.status", {})
      .catch(() => null);
    if (!valid()) {
      return;
    }
    const mode = status && remoteSetupMode(status);
    if (!status || !mode) {
      setOffer(null);
      return;
    }
    const ownAttempt =
      status.channel === "local_operator" ||
      interrupted(status.upgrade?.hostname ?? status.link.hostname);
    if (mode === "people") {
      const people = await client
        .request<FormerPeople | null>("openclawId.formerPeople", {})
        .catch(() => undefined);
      if (!valid()) {
        return;
      }
      if (!people) {
        if (people === null) {
          interrupted(status.link.hostname, false);
        }
        setOffer(null);
        return;
      }
    }
    setOffer(mode);
    if (
      resume &&
      (mode === "resume" ||
        (mode === "people" && ownAttempt) ||
        (mode === "upgrade" &&
          ownAttempt &&
          status.upgrade?.state !== "unavailable" &&
          (status.upgrade?.state !== "available" || interrupted(status.upgrade.hostname))))
    ) {
      void open();
    }
  };
  const menuAction = () => {
    const mode = offer();
    return mode ? { label: t(labels[mode]), open } : null;
  };
  onSettled(() => {
    const onEvent: GatewayEventListener = ({ event, payload }) => {
      if (asNullableRecord(payload)?.activityOnly === true) {
        return;
      }
      if (event === "openclawId.people.changed") {
        if (opened) {
          generation++;
        } else {
          void load(false);
        }
      }
    };
    const stopEvents = gateway.subscribeEvents(onEvent);
    menus.set(gateway, menuAction);
    void load(true);
    return () => {
      disposed = true;
      menus.delete(gateway);
      stopEvents();
    };
  });
  return (
    <Show when={offer() !== "people" && offer()}>
      {(mode) => (
        <button
          type="button"
          class="btn primary"
          data-testid="remote-access-banner"
          onClick={() => void open()}
        >
          {t(labels[mode()])}
        </button>
      )}
    </Show>
  );
}
