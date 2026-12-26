import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import "./owner-devices-dialog.css";
import "./reset-dialog.css";
import "./remote-setup-dialog.css";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerOpenClawIdDialogsEnglish } from "../../i18n/locales/en-openclaw-id-dialogs.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import {
  guardOpenClawIdAccount,
  requestOpenClawIdLinkCode,
  signInWithOpenClawId,
} from "../../lib/openclaw-id/account.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import {
  openOwnerKitProvider,
  type OwnerKitProblem,
} from "../../lib/openclaw-id/owner-kit-provider.ts";
import {
  canSetUpRemoteAccess,
  distinguishMembers,
  prepareRemoteSetup,
  type FormerPeople,
  type RemoteSetupApproval,
} from "../../lib/openclaw-id/remote-setup.ts";
import type { OpenClawIdSignedIn, OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { openClawIdErrorCode } from "../../lib/openclaw-id/ui-error.ts";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createDocumentVisibility } from "../../lib/reactive/platform.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { showToast } from "../../lib/toast.ts";
import { hasPausedAutomations } from "../automation-reset-review.tsx";
import { showConfirmDialog } from "../confirm-dialog.ts";
import { withPromiseModalHost } from "../promise-modal-host.ts";
import { OpenClawAddress } from "./open-claw-address.tsx";
import { ReconnectPeople } from "./reconnect-people.tsx";
import { RecoveryKitForm } from "./recovery-kit-form.tsx";
import { RecoveryKitPanel } from "./recovery-kit-panel.tsx";
import { profileNotice, SetupProfileNotice, type ProfileNotice } from "./setup-profile-notice.tsx";
registerEnglishCatalog(registerOpenClawIdDialogsEnglish);
registerEnglishCatalog(registerOpenClawIdEnglish);
function upgradeFailure(error: unknown) {
  switch (openClawIdErrorCode(error)) {
    case "linked_elsewhere":
      return "openclawId.remoteAccountElsewhere";
    case "profile_linked":
      return "openclawId.remoteAccountLinked";
    case "wrong_domain":
      return "openclawId.errorAddressMismatch";
    case "setup_account_mismatch":
      return "openclawId.remoteResumeAccount";
    case "upgrade_account_mismatch":
      return "openclawId.remoteUpgradeAccount";
    case "upgrade_profile_conflict":
      return "openclawId.remoteUpgradeProfile";
    case "profile_links_changed":
      return "openclawId.remoteProfilesChanged";
    case "upgrade_requires_https":
      return "openclawId.remoteRequiresHttps";
    case "upgrade_members_changed":
      return "openclawId.remoteMembersChanged";
    case "upgrade_binding_changed":
      return "openclawId.remoteBindingChanged";
    case "upgrade_work_unconfirmed":
      return "openclawId.remoteWorkUnconfirmed";
    case "upgrade_inventory_unavailable":
      return "openclawId.remoteInventoryUnavailable";
    case "upgrade_gateway_key_unavailable":
      return "openclawId.remoteGatewayKeyUnavailable";
    case "setup_refused": {
      const details =
        error && typeof error === "object" && "details" in error
          ? asNullableRecord(error.details)
          : null;
      if (details?.step === "discovery_confirm" && details.httpStatus === 404) {
        return "openclawId.remoteDiscoveryUnsupported";
      }
      return details?.step === "account_session" || details?.step === "discovery_confirm"
        ? "openclawId.remoteDiscoveryRefused"
        : undefined;
    }
    default:
      return undefined;
  }
}

/** Null once remote access works. Otherwise, what to say while it starts and once waiting stops. */
function connecting({ status }: OpenClawIdStatusResult) {
  const { state, tunnel, reason } = status;
  if (state === "on" && (!tunnel || (tunnel.state === "running" && tunnel.relayOnline !== false))) {
    return null;
  }
  switch (reason) {
    case "held_elsewhere":
      return {
        failed: false,
        waiting: "openclawId.standbyHeldElsewhere",
        stopped: "openclawId.standbyHeldElsewhere",
      } as const;
    case "stale":
      return { failed: true, stopped: "openclawId.standbyStale" } as const;
    case "unreachable":
      return {
        failed: false,
        waiting: "openclawId.standbyUnreachable",
        stopped: "openclawId.standbyUnreachable",
      } as const;
    default:
      return {
        failed:
          (state !== "on" && state !== "standby") ||
          (tunnel?.state === "unavailable" && tunnel.retryInMs === undefined) ||
          Boolean(tunnel?.relayDenied) ||
          tunnel?.state === "key_refused",
        waiting: "openclawId.standbyChecking",
        stopped: "openclawId.remoteNotReady",
      } as const;
  }
}

function progressKey(next: OpenClawIdStatusResult) {
  const { upgrade, status, link, pendingSetup } = next;
  const setup = [canSetUpRemoteAccess(next), next.setupProblem, next.protocol?.active];
  if (upgrade) {
    return JSON.stringify([...setup, upgrade.state, upgrade.reason]);
  }
  return JSON.stringify([
    ...setup,
    status.state,
    status.reason,
    status.tunnel?.state,
    status.tunnel?.relayOnline,
    Boolean(status.tunnel?.relayDenied),
    status.tunnel?.retryInMs !== undefined,
    link.linked,
    pendingSetup?.bindingDigest,
  ]);
}

function isPreparation(status: OpenClawIdStatusResult) {
  return status.upgrade?.state === "preparing" || status.upgrade?.state === "confirmed";
}

function Impact(props: { impact: NonNullable<OpenClawIdStatusResult["upgrade"]>["impact"] }) {
  const categories = ["ownerDevices", "members", "nodes", "pendingInvites", "automations"] as const;
  const visible = () => categories.filter((key) => props.impact[key] !== 0);
  return (
    <Show when={visible().length}>
      <dl class="id-reset__counts">
        <For each={visible()}>
          {(key) => (
            <div>
              <dt>
                {t(
                  (
                    {
                      ownerDevices: "openclawId.resetOwnerDevices",
                      members: "openclawId.resetMembers",
                      nodes: "openclawId.resetNodes",
                      pendingInvites: "openclawId.resetInvites",
                      automations: "openclawId.remotePaused",
                    } as const
                  )[key],
                )}
              </dt>
              <dd>{props.impact[key] ?? t("openclawId.resetUnknown")}</dd>
            </div>
          )}
        </For>
      </dl>
    </Show>
  );
}

type Setup = Awaited<ReturnType<typeof prepareRemoteSetup>>;
type Step =
  | "changes"
  | "sign"
  | "address"
  | "kit"
  | "confirm"
  | "expired"
  | "progress"
  | "failed"
  | "cancel"
  | "people"
  | "done"
  | "unsupported";
type Outcome = boolean | { search: string };
// Leaves time for the Gateway and Discovery to accept the confirmation before the approval expires.
const APPROVAL_MARGIN_MS = 15_000;
const PROGRESS_CHECK_MS = 2_000;
const PROGRESS_WAIT_MS = 90_000;
const PEOPLE_CHECK_MS = 5_000;
const READ_OPTIONS = { background: true, timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } as const;
type Options = {
  client: GatewayBrowserClient;
  gateway: ApplicationGateway;
  revision: number;
  basePath: string;
  status: OpenClawIdStatusResult;
  interrupted: boolean;
  attempt: (value: boolean) => void;
};
export function showRemoteSetupDialog(options: Options) {
  const { client, gateway, revision, basePath } = options;
  const signal = openClawIdFeatureSignal();
  return withPromiseModalHost<Outcome>({ signal, value: false }, (modal) => {
    modal.render(() => {
      const [status, setStatus] = createSignal(options.status);
      const [step, setStep] = createSignal<Step>("progress");
      const [peopleError, setPeopleError] = createSignal(false);
      const [people, setPeople] = createSignal<FormerPeople | null>(null);
      const [message, setMessage] = createSignal("");
      const [busy, setBusy] = createSignal(false);
      const [stalled, setStalled] = createSignal(false);
      const [waitOver, setWaitOver] = createSignal(false);
      const [name, setName] = createSignal("claw");
      const [checked, setChecked] = createSignal<{ hostname: string; available: boolean } | null>(
        null,
      );
      const [prepared, setPrepared] = createSignal<Setup>();
      const [approval, setApproval] = createSignal<RemoteSetupApproval>();
      const [excluded, setExcluded] = createSignal(new Set<string>());
      const [awaitingPopup, setAwaitingPopup] = createSignal(false);
      const [profile, setProfile] = createSignal<ProfileNotice | null>(null);
      const [kitProblem, setKitProblem] = createSignal<OwnerKitProblem>("browser");
      const [loadingKit, setLoadingKit] = createSignal(false);
      const [saved, setSaved] = createSignal(false);
      const [matched, setMatched] = createSignal(false);
      const upgrade = () => status().upgrade;
      const local = () => status().channel === "local_operator";
      const finished = () => step() === "done" || step() === "unsupported";
      const startingUp = () =>
        status().protocol?.active === "v2" && status().link.linked && !upgrade()
          ? connecting(status())
          : null;
      const members = createMemo(() => distinguishMembers(upgrade()?.members ?? []));
      const eligible = createMemo(() =>
        members().flatMap(({ accountId, label, role }) =>
          role === null ? [] : [{ accountId, label, role }],
        ),
      );
      const selected = createMemo(() =>
        eligible().filter((member) => !excluded().has(member.accountId)),
      );
      const select = (id: string, include: boolean) =>
        setExcluded((previous) => {
          const next = new Set(previous);
          if (include) {
            next.delete(id);
          } else {
            next.add(id);
          }
          return next;
        });
      const everyoneBack = () => {
        const list = people();
        return Boolean(
          list?.ownerDevices.every((row) => row.state === "reconnected") &&
          list.members.every((row) => row.state === "joined") &&
          list.nodes.every((row) => row.state === "paired"),
        );
      };
      const incomplete = () =>
        step() === "people" &&
        people() !== null &&
        (!everyoneBack() || peopleError() || hasPausedAutomations(gateway));
      const [httpsRefused, setHttpsRefused] = createSignal(false);
      const insecureDiscovery = (value: OpenClawIdStatusResult) => {
        const address = value.services.discoveryUrl;
        return !address || !URL.canParse(address) || new URL(address).protocol !== "https:";
      };
      const needsHttps = () => {
        return (
          step() === "changes" &&
          Boolean(upgrade()) &&
          (httpsRefused() || insecureDiscovery(status()))
        );
      };
      const alertMessage = () => (needsHttps() ? t("openclawId.remoteRequiresHttps") : message());
      const hostname = () =>
        upgrade()?.hostname ??
        status().pendingSetup?.hostname ??
        checked()?.hostname ??
        status().link.hostname;
      const code = () => prepared()?.kitId;
      const current = () =>
        !modal.settled &&
        gateway.snapshot.phase === "connected" &&
        gateway.snapshot.client === client &&
        gateway.connectionRevision === revision &&
        readGatewayOperatorAccess(gateway.snapshot).canAdmin;
      const usesDeviceCode = options.status.accountSignIn === "device";
      const dialogLifetime = new AbortController();
      let kitProvider: Parameters<typeof prepareRemoteSetup>[1] | undefined;
      const canMakeKit = async () => {
        if (!kitProvider) {
          setLoadingKit(true);
          setStep("progress");
          const support = await openOwnerKitProvider(dialogLifetime.signal).finally(() =>
            setLoadingKit(false),
          );
          if ("problem" in support) {
            setKitProblem(support.problem);
            setStep("unsupported");
            return false;
          }
          kitProvider = support.provider;
        }
        return true;
      };
      let account: OpenClawIdSignedIn;
      let ownerAccountId: string | undefined;
      let signedInAs: string | undefined;
      let enrollmentCode: string;
      let checkAccount: () => void;
      let attempt = false;
      let running = false;
      let switching = false;
      let cancelling = false;
      let waitLeft = PROGRESS_WAIT_MS;
      let waitStarted: number | undefined;
      let cancelFailed = false;
      let checking = false;
      let actions = 0;
      let lastProgress = "";
      let recheck = false;
      const signInExpired = () => account.exp * 1000 <= Date.now() + 60_000;
      const kitDetails = createMemo(() => {
        const value = prepared();
        return (
          value && {
            kit: { text: value.kit, rootFingerprint: value.kitId },
            hostname: value.hostname,
            owner: account.email,
            createdAt: new Date(),
            subject: value.subject,
          }
        );
      });
      const startWait = () => {
        waitLeft = PROGRESS_WAIT_MS;
        waitStarted = undefined;
        setWaitOver(false);
        setStalled(false);
      };
      const guard = () => {
        if (!current()) {
          throw new Error("Disconnected");
        }
        checkAccount();
      };
      const canRecover = () => step() === "progress" && isPreparation(status()) && !attempt;
      const readStatus = () =>
        client.request<OpenClawIdStatusResult>("openclawId.status", {}, READ_OPTIONS);
      const readPeople = () =>
        client.request<FormerPeople | null>("openclawId.formerPeople", {}, READ_OPTIONS);
      const readProgress = async (wanted: () => boolean) => {
        const next = await readStatus();
        const ready =
          wanted() &&
          next.protocol?.active === "v2" &&
          next.link.linked &&
          !next.upgrade &&
          !next.setupProblem &&
          !connecting(next);
        if (!ready) {
          return { next };
        }
        const list = readPeople();
        await list.catch(() => undefined);
        return { next, list };
      };
      const cancel = async () => {
        const recovering = canRecover();
        if (!current() || switching || (!attempt && !recovering)) {
          return;
        }
        try {
          await client.request("openclawId.authority", {
            action: "setup_cancel",
            ...(usesDeviceCode ? { idToken: account.idToken } : {}),
          });
        } catch (error) {
          if (!current() || !upgrade()) {
            throw error;
          }
          const latest = await readStatus();
          if (recovering) {
            if (current() && latest.upgrade?.state === "available") {
              options.attempt(false);
            }
            await reconcile(latest, false);
            if (current() && isPreparation(latest)) {
              cancelFailed = true;
              setStalled(true);
              setMessage(
                t(
                  openClawIdErrorCode(error) === "setup_refused"
                    ? "openclawId.remoteCancelRefused"
                    : "openclawId.remoteError",
                ),
              );
            }
            return;
          }
          if (
            latest.upgrade?.state !== "available" ||
            latest.upgrade.hostname !== upgrade()?.hostname
          ) {
            throw error;
          }
        }
        if (!current()) {
          return;
        }
        attempt = false;
        options.attempt(false);
        if (recovering) {
          await refresh(false);
        }
      };
      const changes = async (next: OpenClawIdStatusResult) => {
        if (next.upgrade && !insecureDiscovery(next) && !(await canMakeKit())) {
          return;
        }
        setStep("changes");
      };
      const resetAttempt = (inProgress = false) => {
        attempt = false;
        switching = false;
        if (!inProgress || local()) {
          options.attempt(inProgress);
        }
        setPrepared(undefined);
        setApproval(undefined);
        setSaved(false);
        setMatched(false);
        setChecked(null);
      };
      const reconcile = async (
        next: OpenClawIdStatusResult,
        interrupted: boolean,
        refusal?: ReturnType<typeof upgradeFailure>,
        list?: Promise<FormerPeople | null>,
      ) => {
        if (!current()) {
          return;
        }
        if (
          canSetUpRemoteAccess(next) &&
          next.upgrade?.state === "available" &&
          refusal === "openclawId.remoteMembersChanged"
        ) {
          const reviewed = new Map(selected().map((member) => [member.accountId, member.role]));
          setExcluded(
            new Set(
              (next.upgrade.members ?? [])
                .filter((member) => reviewed.get(member.accountId) !== member.role)
                .map((member) => member.accountId),
            ),
          );
          resetAttempt();
          setStatus(next);
          setMessage(t(refusal));
          await changes(next);
          return;
        }
        lastProgress = progressKey(next);
        setStatus(next);
        setMessage(next.upgrade?.reason ?? "");
        const state = next.upgrade?.state;
        if (!canSetUpRemoteAccess(next)) {
          modal.finish(false);
          return;
        }
        if (next.setupProblem) {
          setMessage(next.setupProblem);
          setStep("failed");
          return;
        }
        if (next.pendingSetup) {
          if (switching) {
            setMessage(
              t(
                refusal && refusal !== "openclawId.remoteProfilesChanged"
                  ? refusal
                  : "openclawId.remotePending",
              ),
            );
          }
          switching = false;
          attempt = false;
          setStep("sign");
          return;
        }
        if (state === "failed" || state === "unavailable") {
          setMessage(next.upgrade?.reason ?? t("openclawId.remoteError"));
          setStep("failed");
          return;
        }
        if (state && state !== "available") {
          resetAttempt(true);
          setStalled(waitLeft <= 0);
          setStep("progress");
          return;
        }
        if (next.protocol?.active === "v2" && next.link.linked) {
          const start = connecting(next);
          if (start) {
            const stopped = start.failed || waitLeft <= 0;
            setStalled(stopped);
            setMessage(stopped ? t(start.stopped) : "");
            setStep("progress");
            return;
          }
          const snapshot = await (list ?? readPeople());
          if (!current()) {
            return;
          }
          options.attempt(false);
          setPeople(snapshot);
          setStep(snapshot ? "people" : "done");
          return;
        }
        if (interrupted) {
          options.attempt(false);
          setMessage(
            next.upgrade?.reason ??
              t(
                refusal ??
                  (state === "available" ? "openclawId.remoteRetry" : "openclawId.remoteError"),
              ),
          );
          setStep("failed");
          return;
        }
        await changes(next);
      };
      const refresh = async (interrupted = true) => reconcile(await readStatus(), interrupted);
      let closeButton!: HTMLButtonElement;
      const holdFocus = () => {
        const held = document.activeElement;
        const footer = closeButton?.parentElement;
        if (
          step() !== "progress" ||
          !(held instanceof HTMLButtonElement) ||
          !footer?.contains(held)
        ) {
          return () => {};
        }
        return () =>
          queueMicrotask(() => {
            const active = document.activeElement;
            if (!current() || (active !== held && footer.parentElement?.contains(active))) {
              return;
            }
            focusProgrammatically(held.isConnected && !held.disabled ? held : closeButton, {
              preventScroll: true,
            });
          });
      };
      const run = async (work: () => Promise<void>) => {
        if (running || !current()) {
          return;
        }
        const keepFocus = holdFocus();
        running = true;
        actions++;
        checking = false;
        cancelFailed = false;
        setBusy(true);
        if (step() !== "failed") {
          setMessage("");
        }
        try {
          await work();
        } catch (error) {
          if (!current()) {
            return;
          }
          const refusal = upgradeFailure(error);
          if (
            step() === "cancel" ||
            (attempt &&
              !switching &&
              (openClawIdErrorCode(error) === "setup_refused" || account.exp * 1000 <= Date.now()))
          ) {
            setStep("cancel");
            setMessage(
              refusal
                ? `${t(refusal)} ${t("openclawId.remoteCancelPending")}`
                : t("openclawId.remoteCancelPending"),
            );
          } else if (refusal === "openclawId.remoteRequiresHttps" && !switching) {
            setHttpsRefused(true);
            setStep("changes");
          } else if (step() === "people") {
            setMessage(t("openclawId.remoteDismissError"));
          } else if (switching || step() === "progress") {
            lastProgress = "";
            setStalled(true);
            setStep("progress");
            setMessage(t("openclawId.remoteUnknown"));
          } else {
            setMessage(t(refusal ?? "openclawId.remoteError"));
            setStep("failed");
          }
        } finally {
          running = false;
          if (current()) {
            setBusy(false);
            keepFocus();
            if (recheck) {
              recheck = false;
              void checkProgress();
            }
          }
        }
      };
      const cancelAndClose = async () => {
        await cancel();
        if (current() && (prepared() || saved())) {
          showToast({ severity: "info", message: t("openclawId.remoteCancelled") });
        }
        modal.finish(false);
      };
      const close = () => {
        if (running && step() !== "progress" && !awaitingPopup()) {
          return;
        }
        if (!attempt || switching || step() === "cancel") {
          modal.finish(false);
          return;
        }
        if (step() === "expired" && awaitingPopup()) {
          cancelling = true;
          void cancelAndClose().catch(() => {
            cancelling = false;
            if (!current()) {
              modal.finish(false);
              return;
            }
            setStep("cancel");
            setMessage(t("openclawId.remoteCancelPending"));
          });
          return;
        }
        void run(cancelAndClose);
      };
      const expire = () => {
        setApproval(undefined);
        setMatched(false);
        setStep("expired");
      };
      const authorize = async () => {
        const setup = prepared();
        if (!setup) {
          throw new Error("Missing setup");
        }
        if (signInExpired()) {
          expire();
          return;
        }
        try {
          enrollmentCode = await requestOpenClawIdLinkCode(client, account);
          guard();
          setApproval(await setup.approve());
        } catch (error) {
          if (current() && (signInExpired() || openClawIdErrorCode(error) === "signed_out")) {
            expire();
            return;
          }
          throw error;
        }
        setMatched(false);
        setStep("confirm");
      };
      const publish = async (setup?: RemoteSetupApproval) => {
        const pending = status().pendingSetup;
        if (!setup && !pending) {
          throw new Error("Missing setup");
        }
        if (setup && (signInExpired() || Date.now() + APPROVAL_MARGIN_MS >= setup.expiresAtMs)) {
          expire();
          return;
        }
        const proof = setup
          ? {
              action: "setup_commit",
              ownerProof: await setup.prove(),
              bindingDigest: setup.bindingDigest,
            }
          : { action: "setup_resume", bindingDigest: pending?.bindingDigest };
        guard();
        switching = true;
        startWait();
        setStep("progress");
        setPrepared(undefined);
        setApproval(undefined);
        try {
          const result = await client.request<{ profileLink?: string }>("openclawId.authority", {
            ...proof,
            ...(setup && upgrade() && members().length
              ? {
                  reinvite: {
                    members: selected().map(({ accountId, role }) => ({ accountId, role })),
                  },
                }
              : {}),
            confirmed: true,
            idToken: account.idToken,
            ...(setup && ownerAccountId ? { ownerAccountId } : {}),
            enrollmentCode,
          });
          attempt = false;
          if (usesDeviceCode) {
            setProfile(
              result.profileLink === "link_approval_required"
                ? { message: t("openclawId.remoteOwnerNotLinked"), canLink: false }
                : profileNotice(result.profileLink ?? null),
            );
          }
        } catch (error) {
          if (!current()) {
            return;
          }
          let next = await readStatus();
          if (
            attempt &&
            (next.upgrade?.state === "preparing" ||
              (!next.upgrade && !next.pendingSetup && !next.link.linked))
          ) {
            switching = false;
            await cancel();
            if (!current()) {
              return;
            }
            next = await readStatus();
          }
          await reconcile(next, true, upgradeFailure(error));
          return;
        }
        recheck = true;
      };
      const credential = () =>
        usesDeviceCode
          ? { idToken: account.idToken, ...(ownerAccountId ? { ownerAccountId } : {}) }
          : {};
      const confirmOwner = async (signInEmail: unknown) => {
        const { email, emailVerified, name: accountName } = account;
        const label = email ?? accountName;
        const reasons = [];
        if (!email) {
          reasons.push(t("openclawId.remoteOwnerNoEmail"));
        } else {
          if (!emailVerified) {
            reasons.push(t("openclawId.remoteOwnerUnverified"));
          }
          if (typeof signInEmail !== "string") {
            reasons.push(t("openclawId.remoteOwnerNoSignInEmail"));
          } else if (signInEmail !== email.trim().toLowerCase()) {
            reasons.push(t("openclawId.remoteOwnerDifferent", { email: signInEmail }));
          }
        }
        const confirmed = await showConfirmDialog({
          title: label
            ? t("openclawId.remoteOwnerTitle", { account: label })
            : t("openclawId.remoteOwnerTitleUnnamed"),
          message: [...reasons, t("openclawId.remoteOwnerBody")].join(" "),
          confirmLabel: t("openclawId.remoteOwnerConfirm"),
          cancelLabel: t("openclawId.remoteOwnerOther"),
          signal: dialogLifetime.signal,
        });
        guard();
        ownerAccountId = confirmed ? account.sub : undefined;
        return confirmed;
      };
      const prepare = async (): Promise<void> => {
        guard();
        const address = hostname();
        if (!upgrade() && !checked()?.available) {
          setChecked(
            await client.request("openclawId.authority", {
              action: "check_name",
              name: name().trim().toLowerCase(),
              enrollmentCode,
            }),
          );
          return;
        }
        if (!address) {
          throw new Error("Missing address");
        }
        if (!kitProvider) {
          throw new Error("Missing recovery kit provider");
        }
        const upgrading = Boolean(upgrade());
        let setup: Setup;
        try {
          setup = await prepareRemoteSetup(
            client,
            kitProvider,
            {
              hostname: address,
              accountId: account.sub,
              audience: new URL(status().services.discoveryUrl ?? "").origin,
            },
            guard,
            () => {
              attempt = true;
              options.attempt(upgrading);
            },
            credential,
          );
        } catch (error) {
          if (openClawIdErrorCode(error) === "upgrade_gateway_key_unavailable") {
            setMessage(error instanceof Error ? error.message : t("openclawId.remoteError"));
            setStep("failed");
            return;
          }
          if (openClawIdErrorCode(error) !== "account_unconfirmed" || ownerAccountId) {
            throw error;
          }
          const details = asNullableRecord(asNullableRecord(error)?.details);
          if (await confirmOwner(details?.signInEmail)) {
            await prepare();
          } else {
            setStep("sign");
          }
          return;
        }
        attempt = true;
        setPrepared(setup);
        setStep("kit");
      };
      const signIn = async () => {
        setAwaitingPopup(true);
        let signedIn: OpenClawIdSignedIn;
        try {
          if (usesDeviceCode) {
            const { showDeviceSignInDialog } = await retryControlUiImport(
              () => import("./device-sign-in-dialog.tsx"),
            );
            const done = await showDeviceSignInDialog({
              client,
              basePath,
              signal: AbortSignal.any([dialogLifetime.signal, ...(signal ? [signal] : [])]),
            });
            if (!done) {
              return;
            }
            signedIn = done.signedIn;
          } else {
            signedIn = await signInWithOpenClawId({ client, basePath });
          }
        } catch (error) {
          if (current() && (canRecover() || step() === "expired")) {
            cancelFailed = canRecover();
            setMessage(t("openclawId.error_signIn"));
            return;
          }
          throw error;
        } finally {
          if (current()) {
            setAwaitingPopup(false);
          }
        }
        if (!current() || cancelling) {
          return;
        }
        if (canRecover()) {
          account = signedIn;
          await cancel();
          return;
        }
        if (step() === "cancel") {
          if (signedIn.sub !== account.sub) {
            throw new Error("Setup account changed");
          }
          account = signedIn;
          await cancelAndClose();
          return;
        }
        if (step() === "expired" && signedIn.sub !== account.sub) {
          setMessage(t("openclawId.remoteExpiredAccount"));
          return;
        }
        if (signedInAs !== signedIn.sub) {
          signedInAs = signedIn.sub;
          ownerAccountId = undefined;
          setChecked(null);
        }
        account = signedIn;
        checkAccount = guardOpenClawIdAccount(account);
        if (step() === "expired") {
          await authorize();
          return;
        }
        enrollmentCode = await requestOpenClawIdLinkCode(client, account);
        guard();
        if (status().pendingSetup) {
          await publish();
        } else if (upgrade()) {
          await prepare();
        } else {
          setStep("address");
        }
      };
      const advance = async () => {
        switch (step()) {
          case "failed":
            await cancel();
            resetAttempt();
            await refresh(false);
            return;
          case "changes":
            if (upgrade()) {
              if (!needsHttps()) {
                await signIn();
              }
            } else if (await canMakeKit()) {
              setStep("sign");
            }
            return;
          case "cancel":
          case "expired":
          case "sign":
            await signIn();
            return;
          case "address":
            await prepare();
            return;
          case "kit":
            if (saved()) {
              await authorize();
            }
            return;
          case "confirm":
            if (matched()) {
              await publish(approval());
            }
            return;
          case "progress":
            startWait();
            lastProgress = "";
            recheck = true;
            return;
          case "people":
            if (
              incomplete() &&
              !(await showConfirmDialog({
                title: t("openclawId.remoteClearTitle"),
                message: t("openclawId.remoteClearBody"),
                confirmLabel: t("openclawId.remoteDismiss"),
              }))
            ) {
              return;
            }
            if (!current()) {
              return;
            }
            await client.request("openclawId.formerPeople", { dismiss: true });
            modal.finish(true);
            return;
          default:
            modal.finish(true);
        }
      };
      let peopleRead = 0;
      let readingPeople = false;
      const updatePeople = async () => {
        const read = ++peopleRead;
        readingPeople = true;
        try {
          const snapshot = await readPeople();
          if (!current() || read !== peopleRead || step() !== "people") {
            return;
          }
          if (!snapshot) {
            modal.finish(true);
            return;
          }
          setPeopleError(false);
          setPeople(snapshot);
        } catch {
          if (current() && read === peopleRead) {
            setPeopleError(true);
          }
        } finally {
          if (read === peopleRead) {
            readingPeople = false;
          }
        }
      };
      const checkProgress = async () => {
        if (running || checking) {
          return;
        }
        checking = true;
        const action = actions;
        const read = readProgress(() => action === actions && current());
        const result = await read.catch(() => undefined);
        if (action !== actions) {
          return;
        }
        checking = false;
        if (result ? progressKey(result.next) === lastProgress : message()) {
          return;
        }
        if (
          result &&
          canRecover() &&
          isPreparation(result.next) &&
          canSetUpRemoteAccess(result.next) &&
          !result.next.setupProblem
        ) {
          const keepFocus = holdFocus();
          lastProgress = progressKey(result.next);
          setStatus(result.next);
          if (!cancelFailed) {
            setStalled(waitLeft <= 0);
            setMessage(result.next.upgrade?.reason ?? "");
          }
          keepFocus();
          return;
        }
        if (step() === "progress") {
          await run(() => read.then(({ next, list }) => reconcile(next, true, undefined, list)));
        }
      };
      const stopWaiting = () => {
        setWaitOver(true);
        if (stalled()) {
          return;
        }
        const stopped = startingUp()?.stopped;
        setStalled(true);
        if (stopped) {
          setMessage(t(stopped));
        }
      };
      const waiting = () => step() === "progress" && !waitOver();
      const visible = createDocumentVisibility();
      createTimeout(
        () => {
          waitLeft = 0;
          waitStarted = undefined;
          stopWaiting();
        },
        () => {
          const counting = waiting() && !busy() && visible();
          const now = performance.now();
          waitLeft -= now - (waitStarted ?? now);
          waitStarted = counting ? now : undefined;
          return counting ? waitLeft : undefined;
        },
      );
      useVisiblePoll(PROGRESS_CHECK_MS, () => void checkProgress(), { enabled: waiting });
      useVisiblePoll(
        PEOPLE_CHECK_MS,
        () => {
          if (!readingPeople) {
            void updatePeople();
          }
        },
        { enabled: () => step() === "people" && !local() && !everyoneBack() },
      );
      const update = () => {
        if (step() === "people") {
          void updatePeople();
        }
        if (step() === "progress") {
          void checkProgress();
        }
      };
      onSettled(() => {
        const stop = gateway.subscribe(() => {
          if (!current()) {
            modal.finish(false);
          }
        });
        const onEvent: GatewayEventListener = ({ event, payload }) => {
          if (asNullableRecord(payload)?.activityOnly === true) {
            return;
          }
          if (event === "openclawId.people.changed") {
            update();
          }
        };
        const events = gateway.subscribeEvents(onEvent);
        const stopFocus = listen(window, "focus", () => {
          if (!local()) {
            update();
          }
        });
        void run(() => reconcile(options.status, options.interrupted));
        return () => {
          dialogLifetime.abort();
          stop();
          events();
          stopFocus();
        };
      });
      const stage = () => {
        switch (step()) {
          case "changes":
            return 1;
          case "kit":
            return 2;
          case "confirm":
          case "expired":
            return 3;
          case "progress":
            return loadingKit() ? 1 : 3;
          case "people":
            return 4;
          default:
            return null;
        }
      };
      const title = () =>
        t(
          (
            {
              changes: upgrade() ? "openclawId.remoteChanges" : "openclawId.remoteSetup",
              sign: status().pendingSetup ? "openclawId.remoteResume" : "openclawId.signIn",
              address: "openclawId.remoteAddress",
              kit: upgrade() ? "openclawId.remoteUpgradeKit" : "openclawId.remoteKit",
              confirm: upgrade() ? "openclawId.remoteConfirmUpgrade" : "openclawId.remoteConfirm",
              expired: "openclawId.remoteExpired",
              progress: upgrade() ? "openclawId.remoteUpgrade" : "openclawId.remoteSetup",
              failed: "openclawId.remoteFailed",
              cancel: "openclawId.remoteFailed",
              people: "openclawId.remoteUpgraded",
              done: "openclawId.remoteDone",
              unsupported: "openclawId.remoteKit",
            } as const
          )[step()],
        );
      const action = () =>
        t(
          (
            {
              changes: upgrade() ? "openclawId.remoteUpgradeSign" : "openclawId.continue",
              sign: "openclawId.signIn",
              address:
                !upgrade() && !checked()?.available
                  ? "openclawId.remoteCheck"
                  : "openclawId.continue",
              kit: "openclawId.continue",
              confirm: upgrade() ? "openclawId.remoteSwitch" : "openclawId.remoteFinish",
              expired: "openclawId.remoteSignInAgain",
              progress: "common.refresh",
              failed: "openclawId.remoteAgain",
              cancel: "openclawId.remoteCancelSignIn",
              people: "openclawId.remoteDismiss",
              done: "common.close",
              unsupported: "common.close",
            } as const
          )[step()],
        );
      const progress = () =>
        t(
          loadingKit()
            ? "openclawId.remoteKitLoading"
            : (startingUp()?.waiting ??
                (upgrade()?.state === "retiring"
                  ? "openclawId.remoteRetiring"
                  : upgrade()?.state === "confirmed"
                    ? "openclawId.remoteConfirmed"
                    : upgrade()?.state === "preparing"
                      ? "openclawId.remotePreparing"
                      : "openclawId.remoteSwitching")),
        );
      return (
        <openclaw-modal-dialog
          class="openclaw-id-owner-dialog remote-setup"
          label={title()}
          onModal-cancel={(event) => {
            event.preventDefault();
            close();
          }}
        >
          <div class="exec-approval-card openclaw-id-devices id-reset" data-remote-step={step()}>
            <Show when={(upgrade() || step() === "people") && stage()}>
              {(number) => (
                <div class="remote-setup__eyebrow">
                  {t("openclawId.remoteSteps", { step: String(number()) })}
                </div>
              )}
            </Show>
            <h2 class="openclaw-id-devices__title">{title()}</h2>
            <div class="id-reset__body">
              <Show when={alertMessage()}>
                <p role="alert" class="callout danger">
                  {alertMessage()}
                </p>
              </Show>
              <Switch>
                <Match when={step() === "changes"}>
                  <Show when={upgrade()} fallback={<p>{t("openclawId.remoteNew")}</p>}>
                    {(change) => (
                      <>
                        <strong class="remote-setup__address">{change().hostname}</strong>
                        <p>{t("openclawId.remoteKeep")}</p>
                        <Impact impact={change().impact} />
                        <Show when={change().impact.members > eligible().length}>
                          <p>{t("openclawId.remoteAssignLater")}</p>
                        </Show>
                        <Show when={members().length > 0}>
                          <section class="remote-setup__invites">
                            <label class="id-reset__confirm">
                              <input
                                type="checkbox"
                                checked={
                                  eligible().length > 0 && selected().length === eligible().length
                                }
                                prop:indeterminate={
                                  selected().length > 0 && selected().length < eligible().length
                                }
                                disabled={busy() || !eligible().length}
                                onChange={(event) =>
                                  setExcluded(
                                    event.currentTarget.checked
                                      ? new Set()
                                      : new Set(members().map((member) => member.accountId)),
                                  )
                                }
                              />
                              <strong>{t("openclawId.remoteInviteAll")}</strong>
                            </label>
                            <p>
                              {t(
                                selected().length
                                  ? "openclawId.remoteGrant"
                                  : "openclawId.remoteNoGrant",
                              )}
                            </p>
                            <ul>
                              <For each={members()}>
                                {(member) => (
                                  <li>
                                    <label class="id-reset__confirm">
                                      <input
                                        type="checkbox"
                                        checked={
                                          member.role !== null && !excluded().has(member.accountId)
                                        }
                                        disabled={busy() || member.role === null}
                                        onChange={(event) =>
                                          select(member.accountId, event.currentTarget.checked)
                                        }
                                      />
                                      {member.label} ·{" "}
                                      {member.role ?? t("openclawId.remoteUnassigned")}
                                    </label>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </section>
                        </Show>
                      </>
                    )}
                  </Show>
                </Match>
                <Match when={step() === "unsupported"}>
                  <p>
                    {t(
                      {
                        insecure: "openclawId.remoteKitInsecure",
                        browser: "openclawId.remoteKitBrowser",
                        module: "openclawId.remoteKitModule",
                      }[kitProblem()],
                    )}
                  </p>
                </Match>
                <Match when={step() === "sign"}>
                  <p>{t("openclawId.remoteSign")}</p>
                  <strong>{hostname()}</strong>
                </Match>
                <Match when={step() === "address"}>
                  <Show when={!upgrade()}>
                    <label class="field">
                      {t("openclawId.clawName")}
                      <input
                        disabled={busy()}
                        value={name()}
                        onInput={(event) => {
                          setChecked(null);
                          setName(event.currentTarget.value);
                        }}
                      />
                    </label>
                  </Show>
                  <strong>
                    {checked()?.available === false
                      ? t("openclawId.nameTaken", { host: hostname() ?? "" })
                      : hostname()}
                  </strong>
                </Match>
                <Match when={step() === "kit" && kitDetails()}>
                  {(details) => (
                    <>
                      <p>
                        {t(upgrade() ? "openclawId.remoteUpgradeSafe" : "openclawId.remoteSafe")}
                      </p>
                      <RecoveryKitForm
                        details={details()}
                        accountEmail={details().owner}
                        saved={saved()}
                        onContinue={() => void run(advance)}
                      >
                        <RecoveryKitPanel
                          details={details()}
                          accountEmail={details().owner}
                          saved={saved()}
                          onSaved={setSaved}
                        />
                      </RecoveryKitForm>
                    </>
                  )}
                </Match>
                <Match when={step() === "confirm"}>
                  <div class="remote-setup__binding">
                    <strong>{hostname()}</strong>
                    <code>{code()}</code>
                  </div>
                  <p>{t("openclawId.remoteCompare")}</p>
                  <label class="id-reset__confirm">
                    <input
                      type="checkbox"
                      onChange={(event) => setMatched(event.currentTarget.checked)}
                    />
                    {t("openclawId.remoteMatch")}
                  </label>
                  <Show when={upgrade()}>
                    {(change) => (
                      <>
                        <p>{t("openclawId.remoteFinal")}</p>
                        <Impact impact={change().impact} />
                        <Show when={members().length > 0}>
                          <p>
                            {selected().length
                              ? t("openclawId.remoteGrantSummary", {
                                  members: selected()
                                    .map((member) => `${member.label} · ${member.role}`)
                                    .join(", "),
                                })
                              : t("openclawId.remoteNoGrant")}
                          </p>
                        </Show>
                      </>
                    )}
                  </Show>
                </Match>
                <Match when={step() === "expired"}>
                  <p>{t("openclawId.remoteExpiredBody")}</p>
                  <div class="remote-setup__binding">
                    <strong>{hostname()}</strong>
                    <code>{code()}</code>
                  </div>
                </Match>
                <Match when={step() === "progress"}>
                  <Show when={!message()}>
                    <p role="status" class="remote-setup__progress">
                      <Show when={loadingKit() || !stalled()}>
                        <span class="btn__spinner" aria-hidden="true" />
                      </Show>
                      {progress()}
                    </p>
                  </Show>
                  <Show when={upgrade() && !loadingKit()}>
                    <p>{t("openclawId.remoteDuring")}</p>
                  </Show>
                </Match>
                <Match when={step() === "people" && people()}>
                  {(snapshot) => (
                    <>
                      <Show when={peopleError()}>
                        <div role="alert">
                          {t("openclawId.remoteLiveError")}{" "}
                          <button type="button" class="btn" onClick={() => void updatePeople()}>
                            {t("common.retry")}
                          </button>
                        </div>
                      </Show>
                      <Show when={profile()}>
                        {(notice) => (
                          <SetupProfileNotice
                            notice={notice()}
                            client={client}
                            active={current}
                            onChange={setProfile}
                          />
                        )}
                      </Show>
                      <ReconnectPeople
                        canApprove={local()}
                        people={snapshot()}
                        review={(search) => modal.finish({ search })}
                        busy={busy()}
                        run={run}
                        gateway={gateway}
                        client={client}
                        current={current}
                        hostname={status().link.hostname ?? ""}
                        clawId={status().link.clawId ?? ""}
                      />
                    </>
                  )}
                </Match>
                <Match when={step() === "done"}>
                  <strong>{hostname()}</strong>
                  <Show when={!local() && hostname()}>
                    {(address) => <OpenClawAddress hostname={address()} />}
                  </Show>
                  <Show when={profile()}>
                    {(notice) => (
                      <SetupProfileNotice
                        notice={notice()}
                        client={client}
                        active={current}
                        onChange={setProfile}
                      />
                    )}
                  </Show>
                </Match>
              </Switch>
            </div>
            <Show when={step() === "people"}>
              <p class="remote-setup__later">{t("openclawId.remoteReturn")}</p>
            </Show>
            <openclaw-modal-actions class="exec-approval-actions">
              <button
                ref={(element) => (closeButton = element)}
                class={[
                  "btn",
                  {
                    primary:
                      step() === "unsupported" || (local() && (step() === "done" || incomplete())),
                  },
                ]}
                type="button"
                disabled={busy() && step() !== "progress" && !awaitingPopup()}
                onClick={() => (finished() ? modal.finish(true) : close())}
              >
                {t(
                  step() === "people" && local()
                    ? "openclawId.remoteLater"
                    : finished() ||
                        step() === "people" ||
                        step() === "progress" ||
                        step() === "cancel"
                      ? "common.close"
                      : "common.cancel",
                )}
              </button>
              <Show when={canRecover()}>
                <button
                  class="btn"
                  type="button"
                  disabled={busy()}
                  onClick={() => void run(signIn)}
                >
                  {t("openclawId.remoteCancelSignIn")}
                </button>
              </Show>
              <Show
                when={
                  step() === "progress"
                    ? stalled() && !loadingKit()
                    : !finished() && (local() || step() !== "people")
                }
              >
                <button
                  class={["btn", { primary: !incomplete() }]}
                  type={step() === "kit" ? "submit" : "button"}
                  form={step() === "kit" ? "openclaw-recovery-kit" : undefined}
                  disabled={
                    busy() ||
                    needsHttps() ||
                    (step() === "kit" && !saved()) ||
                    (step() === "confirm" && !matched()) ||
                    (step() === "address" && !upgrade() && !name().trim())
                  }
                  onClick={() => {
                    if (step() !== "kit") {
                      void run(advance);
                    }
                  }}
                >
                  {action()}
                </button>
              </Show>
            </openclaw-modal-actions>
          </div>
        </openclaw-modal-dialog>
      );
    });
  });
}
