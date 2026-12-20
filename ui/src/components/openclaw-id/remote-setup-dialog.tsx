import "./owner-devices-dialog.css";
import "./reset-dialog.css";
import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { registerOpenClawIdDialogsEnglish } from "../../i18n/locales/en-openclaw-id-dialogs.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { downloadTextFile } from "../../lib/download.ts";
import {
  guardOpenClawIdAccount,
  requestOpenClawIdLinkCode,
  signInWithOpenClawId,
} from "../../lib/openclaw-id/account.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import {
  prepareRemoteSetup,
  supportsOwnerKit,
  type FormerPeople,
} from "../../lib/openclaw-id/remote-setup.ts";
import type { OpenClawIdSignedIn, OpenClawIdStatusResult } from "../../lib/openclaw-id/types.ts";
import { openClawIdErrorCode } from "../../lib/openclaw-id/ui-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { withPromiseModalHost } from "../promise-modal-host.ts";
import { ReconnectPeople } from "./reconnect-people.tsx";
registerEnglishCatalog(registerOpenClawIdDialogsEnglish);
registerEnglishCatalog(registerOpenClawIdEnglish);
function upgradeFailure(error: unknown) {
  switch (openClawIdErrorCode(error)) {
    case "upgrade_requires_https":
      return "openclawId.remoteRequiresHttps";
    case "upgrade_binding_changed":
      return "openclawId.remoteBindingChanged";
    case "upgrade_inventory_unavailable":
      return "openclawId.remoteInventoryUnavailable";
    case "upgrade_gateway_key_unavailable":
      return "openclawId.remoteGatewayKeyUnavailable";
    default:
      return undefined;
  }
}

type Setup = Awaited<ReturnType<typeof prepareRemoteSetup>>;
type Step =
  | "changes"
  | "sign"
  | "address"
  | "kit"
  | "confirm"
  | "progress"
  | "failed"
  | "people"
  | "done"
  | "unsupported";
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
  return withPromiseModalHost({ signal: openClawIdFeatureSignal(), value: false }, (modal) => {
    modal.render(() => {
      const [status, setStatus] = createSignal(options.status);
      const [step, setStep] = createSignal<Step>("progress");
      const [people, setPeople] = createSignal<FormerPeople | null>(null);
      const [message, setMessage] = createSignal("");
      const [busy, setBusy] = createSignal(false);
      const [name, setName] = createSignal("claw");
      const [checked, setChecked] = createSignal<{ hostname: string; available: boolean } | null>(
        null,
      );
      const [prepared, setPrepared] = createSignal<Setup>();
      const [downloaded, setDownloaded] = createSignal(false);
      const [saved, setSaved] = createSignal(false);
      const [matched, setMatched] = createSignal(false);
      const upgrade = () => status().upgrade;
      const [httpsRefused, setHttpsRefused] = createSignal(false);
      const needsHttps = () => {
        const address = status().services.discoveryUrl;
        return (
          step() === "changes" &&
          Boolean(upgrade()) &&
          (httpsRefused() ||
            !address ||
            !URL.canParse(address) ||
            new URL(address).protocol !== "https:")
        );
      };
      const alertMessage = () => (needsHttps() ? t("openclawId.remoteRequiresHttps") : message());
      const hostname = () =>
        upgrade()?.hostname ??
        status().pendingSetup?.hostname ??
        checked()?.hostname ??
        status().link.hostname;
      const code = () => prepared()?.bindingDigest.slice(0, 12);
      const current = () =>
        !modal.settled &&
        gateway.snapshot.phase === "connected" &&
        gateway.snapshot.client === client &&
        gateway.connectionRevision === revision &&
        readGatewayOperatorAccess(gateway.snapshot).canAdmin;
      let account: OpenClawIdSignedIn;
      let enrollmentCode: string;
      let checkAccount: () => void;
      let attempt = false;
      let running = false;
      let switching = false;
      const guard = () => {
        if (!current()) {
          throw new Error("Disconnected");
        }
        checkAccount();
      };
      const cancel = async () => {
        if (!attempt || switching || !current()) {
          return;
        }
        try {
          await client.request("openclawId.authority", { action: "setup_cancel" });
        } catch (error) {
          if (!current() || !upgrade()) {
            throw error;
          }
          const latest = await client.request<OpenClawIdStatusResult>("openclawId.status", {});
          if (
            latest.upgrade?.state !== "available" ||
            latest.upgrade.hostname !== upgrade()?.hostname
          ) {
            throw error;
          }
        }
        attempt = false;
        options.attempt(false);
      };
      const reconcile = async (
        next: OpenClawIdStatusResult,
        interrupted: boolean,
        refusal?: ReturnType<typeof upgradeFailure>,
      ) => {
        if (!current()) {
          return;
        }
        setStatus(next);
        setMessage("");
        const state = next.upgrade?.state;
        if (next.channel !== "local_operator") {
          modal.finish(false);
          return;
        }
        if (next.pendingSetup) {
          if (switching) {
            setMessage(t("openclawId.remotePending"));
          }
          switching = false;
          attempt = false;
          setStep("sign");
          return;
        }
        if (state === "failed") {
          setMessage(next.upgrade?.reason ?? t("openclawId.remoteError"));
          setStep("failed");
          return;
        }
        if (state && state !== "available") {
          setStep("progress");
          options.attempt(true);
          return;
        }
        if (next.protocol?.active === "v2" && next.link.linked) {
          options.attempt(false);
          if (
            next.status.state !== "on" ||
            (next.status.tunnel &&
              (next.status.tunnel.state !== "running" || next.status.tunnel.relayOnline === false))
          ) {
            setStep("progress");
            setMessage(
              t(
                next.status.reason === "held_elsewhere"
                  ? "openclawId.standbyHeldElsewhere"
                  : next.status.reason === "stale"
                    ? "openclawId.standbyStale"
                    : next.status.reason === "unreachable"
                      ? "openclawId.standbyUnreachable"
                      : next.status.reason === "checking"
                        ? "openclawId.standbyChecking"
                        : "openclawId.remoteNotReady",
              ),
            );
            return;
          }
          const snapshot = await client.request<FormerPeople | null>("openclawId.formerPeople", {});
          if (!current()) {
            return;
          }
          setPeople(snapshot);
          setStep(snapshot ? "people" : "done");
          return;
        }
        if (interrupted) {
          options.attempt(false);
          setMessage(
            t(
              refusal ??
                (state === "available" ? "openclawId.remoteRetry" : "openclawId.remoteError"),
            ),
          );
          setStep("failed");
          return;
        }
        setStep("changes");
      };
      const refresh = async () =>
        reconcile(await client.request<OpenClawIdStatusResult>("openclawId.status", {}), true);
      const run = async (work: () => Promise<void>) => {
        if (running || !current()) {
          return;
        }
        running = true;
        setBusy(true);
        setMessage("");
        try {
          await work();
        } catch (error) {
          if (!current()) {
            return;
          }
          const refusal = upgradeFailure(error);
          if (refusal === "openclawId.remoteRequiresHttps" && !switching) {
            setHttpsRefused(true);
            setStep("changes");
          } else if (step() === "people") {
            setMessage(t("openclawId.remoteDismissError"));
          } else if (switching || step() === "progress") {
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
          }
        }
      };
      const cancelAndClose = async () => {
        await cancel();
        modal.finish(false);
      };
      const close = () => {
        if (running && step() !== "progress" && step() !== "sign") {
          return;
        }
        if (!attempt || switching) {
          modal.finish(false);
          return;
        }
        void run(cancelAndClose);
      };
      const publish = async (setup?: Setup) => {
        const pending = status().pendingSetup;
        if (!setup && !pending) {
          throw new Error("Missing setup");
        }
        const proof = setup
          ? {
              action: "setup_commit",
              ownerProof: await setup.prove(),
              bindingDigest: setup.bindingDigest,
            }
          : { action: "setup_resume", bindingDigest: pending?.bindingDigest };
        guard();
        if (setup && Date.now() >= setup.expiresAtMs) {
          throw new Error("Expired");
        }
        switching = true;
        setStep("progress");
        setPrepared(undefined);
        try {
          await client.request("openclawId.authority", {
            ...proof,
            confirmed: true,
            idToken: account.idToken,
            enrollmentCode,
          });
          attempt = false;
        } catch (error) {
          if (!current()) {
            return;
          }
          const next = await client.request<OpenClawIdStatusResult>("openclawId.status", {});
          if (
            attempt &&
            (next.upgrade?.state === "preparing" ||
              (!next.upgrade && !next.pendingSetup && !next.link.linked))
          ) {
            switching = false;
            await cancel();
            await refresh();
            return;
          }
          await reconcile(next, true, upgradeFailure(error));
          return;
        }
        if (current()) {
          await refresh();
        }
      };
      const advance = async () => {
        switch (step()) {
          case "failed":
            await cancel();
            switching = false;
            setPrepared(undefined);
            setDownloaded(false);
            setSaved(false);
            setMatched(false);
            setChecked(null);
            setStep(status().pendingSetup ? "sign" : "changes");
            return;
          case "changes":
            setStep((await supportsOwnerKit()) ? "sign" : "unsupported");
            return;
          case "sign":
            account = await signInWithOpenClawId({ client, basePath });
            if (!current()) {
              return;
            }
            checkAccount = guardOpenClawIdAccount(account);
            enrollmentCode = await requestOpenClawIdLinkCode(client, account);
            guard();
            if (status().pendingSetup) {
              await publish();
            } else {
              setStep("address");
            }
            return;
          case "address": {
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
            const upgrading = Boolean(upgrade());
            const setup = await prepareRemoteSetup(
              client,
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
            );
            attempt = true;
            setPrepared(setup);
            setStep("kit");
            return;
          }
          case "kit":
            if (saved() && downloaded()) {
              setStep("confirm");
            }
            return;
          case "confirm":
            if (matched()) {
              await publish(prepared());
            }
            return;
          case "progress":
            await refresh();
            return;
          case "people":
            await client.request("openclawId.formerPeople", { dismiss: true });
            modal.finish(true);
            return;
          default:
            modal.finish(true);
        }
      };
      onSettled(() => {
        const stop = gateway.subscribe(() => {
          if (!current()) {
            modal.finish(false);
          }
        });
        const onEvent: GatewayEventListener = ({ event }) => {
          if (event === "openclawId.people.changed" && step() === "progress" && !running) {
            void run(refresh);
          }
        };
        const events = gateway.subscribeEvents(onEvent);
        void run(() => reconcile(options.status, options.interrupted));
        return () => {
          stop();
          events();
        };
      });
      const title = () =>
        t(
          (
            {
              changes: upgrade() ? "openclawId.remoteChanges" : "openclawId.remoteSetup",
              sign: status().pendingSetup ? "openclawId.remoteResume" : "openclawId.signIn",
              address: "openclawId.remoteAddress",
              kit: "openclawId.remoteKit",
              confirm: "openclawId.remoteConfirm",
              progress: upgrade() ? "openclawId.remoteUpgrade" : "openclawId.remoteSetup",
              failed: "openclawId.remoteFailed",
              people: "openclawId.remotePeople",
              done: "openclawId.remoteDone",
              unsupported: "openclawId.remoteKit",
            } as const
          )[step()],
        );
      const action = () =>
        t(
          (
            {
              changes: "openclawId.continue",
              sign: "openclawId.signIn",
              address:
                !upgrade() && !checked()?.available
                  ? "openclawId.remoteCheck"
                  : "openclawId.continue",
              kit: "openclawId.continue",
              confirm: upgrade() ? "openclawId.remoteSwitch" : "openclawId.remoteFinish",
              progress: "common.refresh",
              failed: "openclawId.remoteAgain",
              people: "openclawId.remoteDismiss",
              done: "common.close",
              unsupported: "common.close",
            } as const
          )[step()],
        );
      const progress = () =>
        t(
          upgrade()?.state === "retiring"
            ? "openclawId.remoteRetiring"
            : upgrade()?.state === "confirmed"
              ? "openclawId.remoteConfirmed"
              : upgrade()?.state === "preparing"
                ? "openclawId.remotePreparing"
                : "openclawId.remoteSwitching",
        );
      return (
        <openclaw-modal-dialog
          class="openclaw-id-owner-dialog"
          label={title()}
          onModal-cancel={close}
        >
          <div class="exec-approval-card openclaw-id-devices id-reset" data-remote-step={step()}>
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
                        <strong>{change().hostname}</strong>
                        <p>{t("openclawId.remoteKeep")}</p>
                        <dl class="id-reset__counts">
                          <For
                            each={
                              [
                                "ownerDevices",
                                "members",
                                "nodes",
                                "pendingInvites",
                                "automations",
                              ] as const
                            }
                          >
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
                                <dd>{change().impact[key] ?? t("openclawId.resetUnknown")}</dd>
                              </div>
                            )}
                          </For>
                        </dl>
                      </>
                    )}
                  </Show>
                </Match>
                <Match when={step() === "unsupported"}>
                  <p>{t("openclawId.remoteUnsupported")}</p>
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
                <Match when={step() === "kit"}>
                  <p>{t("openclawId.remoteSafe")}</p>
                  <code>{code()}</code>
                  <button
                    class="btn"
                    type="button"
                    onClick={() => {
                      const value = prepared();
                      if (value) {
                        downloadTextFile(`${value.hostname}-recovery-${code()}.txt`, value.kit);
                        setDownloaded(true);
                      }
                    }}
                  >
                    {t("openclawId.downloadKit")}
                  </button>
                  <label class="id-reset__confirm">
                    <input
                      type="checkbox"
                      disabled={!downloaded()}
                      onChange={(event) => setSaved(event.currentTarget.checked)}
                    />
                    {t("openclawId.remoteSaved")}
                  </label>
                </Match>
                <Match when={step() === "confirm"}>
                  <strong>{hostname()}</strong>
                  <p>{t("openclawId.remoteCompare")}</p>
                  <code>{code()}</code>
                  <label class="id-reset__confirm">
                    <input
                      type="checkbox"
                      onChange={(event) => setMatched(event.currentTarget.checked)}
                    />
                    {t("openclawId.remoteMatch")}
                  </label>
                </Match>
                <Match when={step() === "progress"}>
                  <Show when={!message()}>
                    <p role="status">{progress()}</p>
                  </Show>
                </Match>
                <Match when={step() === "people" && people()}>
                  {(snapshot) => (
                    <ReconnectPeople
                      people={snapshot()}
                      gateway={gateway}
                      client={client}
                      revision={revision}
                      current={current}
                      hostname={status().link.hostname ?? ""}
                      clawId={status().link.clawId ?? ""}
                    />
                  )}
                </Match>
                <Match when={step() === "done"}>
                  <strong>{hostname()}</strong>
                </Match>
              </Switch>
            </div>
            <openclaw-modal-actions class="exec-approval-actions">
              <Show when={step() !== "done" && step() !== "unsupported"}>
                <button
                  class="btn"
                  type="button"
                  disabled={busy() && step() !== "progress" && step() !== "sign"}
                  onClick={close}
                >
                  {t(
                    step() === "people"
                      ? "openclawId.remoteLater"
                      : step() === "progress"
                        ? "common.close"
                        : "common.cancel",
                  )}
                </button>
              </Show>
              <button
                class="btn primary"
                type="button"
                disabled={
                  busy() ||
                  needsHttps() ||
                  (step() === "kit" && (!downloaded() || !saved())) ||
                  (step() === "confirm" && !matched()) ||
                  (step() === "address" && !upgrade() && !name().trim())
                }
                onClick={() => void run(advance)}
              >
                {action()}
              </button>
            </openclaw-modal-actions>
          </div>
        </openclaw-modal-dialog>
      );
    });
  });
}
