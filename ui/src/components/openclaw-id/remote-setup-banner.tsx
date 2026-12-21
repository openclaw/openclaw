import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { pauseOwnerApprovalNotifications } from "../../lib/openclaw-id/owner-approval-notifications.ts";
import type { FormerPeople } from "../../lib/openclaw-id/remote-setup.ts";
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
type Offer = {
  mode: keyof typeof labels;
  status: OpenClawIdStatusResult;
  client: GatewayBrowserClient;
  revision: number;
};
const menus = new WeakMap<
  ApplicationGateway,
  () => { label: string; open: () => Promise<void> } | null
>();
export function remoteSetupAction(gateway: ApplicationGateway) {
  return menus.get(gateway)?.();
}
function remoteSetupMode(status: OpenClawIdStatusResult) {
  if (status.channel !== "local_operator" || status.status.state === "off") {
    return null;
  }
  if (status.pendingSetup) {
    return "resume";
  }
  if (status.upgrade) {
    return "upgrade";
  }
  if (status.protocol?.active === "v2" && status.link.linked && status.owner) {
    return "people";
  }
  return !status.link.linked &&
    status.protocol?.active === null &&
    status.protocol.offered === "v2" &&
    status.remoteAccessSetup === "local"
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
export function RemoteSetupBanner() {
  const { gateway, basePath, navigate } = useApplication();
  const [offer, setOffer] = createSignal<Offer | null>(null);
  let generation = 0;
  let opened: number | undefined;
  let revision: number | undefined;
  const current = (owner: Pick<Offer, "client" | "revision">) =>
    revision === owner.revision &&
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === owner.client &&
    gateway.connectionRevision === owner.revision &&
    readGatewayOperatorAccess(gateway.snapshot).canAdmin;
  const open = async (owner: Offer) => {
    if (!current(owner) || opened === owner.revision) {
      return;
    }
    opened = owner.revision;
    const resumeNotices =
      owner.mode === "upgrade" ? pauseOwnerApprovalNotifications(gateway) : undefined;
    try {
      const { showRemoteSetupDialog } = await retryControlUiImport(
        () => import("./remote-setup-dialog.tsx"),
      );
      if (!current(owner)) {
        return;
      }
      const hostname = owner.status.upgrade?.hostname ?? owner.status.link.hostname;
      const result = await showRemoteSetupDialog({
        ...owner,
        gateway,
        basePath,
        interrupted: interrupted(hostname),
        attempt: (value) => interrupted(hostname, value),
      });
      if (typeof result === "object" && current(owner)) {
        navigate("access", result);
      }
    } catch {
      if (current(owner)) {
        showToast({ severity: "error", message: t("openclawId.error_setup") });
      }
    } finally {
      resumeNotices?.();
      if (opened === owner.revision) {
        opened = undefined;
        if (current(owner)) {
          void load(false);
        }
      }
    }
  };
  const load = async (resume: boolean) => {
    const id = ++generation;
    const client = gateway.snapshot.client;
    if (!client || revision === undefined) {
      return;
    }
    const owner = { client, revision };
    const valid = () => id === generation && current(owner);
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
    if (mode === "people") {
      interrupted(status.link.hostname, false);
      const people = await client
        .request<FormerPeople | null>("openclawId.formerPeople", {})
        .catch(() => undefined);
      if (!valid()) {
        return;
      }
      if (!people) {
        setOffer(null);
        return;
      }
    }
    const next: Offer = { ...owner, status, mode };
    setOffer(next);
    if (
      resume &&
      (mode === "resume" ||
        mode === "people" ||
        (mode === "upgrade" &&
          (status.upgrade?.state !== "available" || interrupted(status.upgrade.hostname))))
    ) {
      void open(next);
    }
  };
  const menuAction = () => {
    const initialOffer = offer();
    return initialOffer
      ? { label: t(labels[initialOffer.mode]), open: () => open(initialOffer) }
      : null;
  };
  onSettled(() => {
    const synchronize = () => {
      const snapshot = gateway.snapshot;
      const next =
        snapshot.phase === "connected" &&
        snapshot.client &&
        readGatewayOperatorAccess(snapshot).canAdmin
          ? gateway.connectionRevision
          : undefined;
      if (next === revision) {
        return;
      }
      revision = next;
      setOffer(null);
      opened = undefined;
      void load(true);
    };
    const onEvent: GatewayEventListener = ({ event, payload }) => {
      if (asNullableRecord(payload)?.activityOnly === true) {
        return;
      }
      if (event === "openclawId.people.changed" && opened === undefined) {
        void load(false);
      }
    };
    const stop = gateway.subscribe(synchronize);
    const stopEvents = gateway.subscribeEvents(onEvent);
    menus.set(gateway, menuAction);
    synchronize();
    return () => {
      generation++;
      revision = undefined;
      menus.delete(gateway);
      stopEvents();
      stop();
    };
  });
  return (
    <Show when={offer()}>
      {(entry) => (
        <Show when={entry().mode !== "people"}>
          <button
            type="button"
            class="btn primary"
            data-testid="remote-access-banner"
            onClick={() => void open(entry())}
          >
            {t(labels[entry().mode])}
          </button>
        </Show>
      )}
    </Show>
  );
}
