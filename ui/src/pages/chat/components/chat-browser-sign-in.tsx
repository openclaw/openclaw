import { createSignal, onSettled } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { ApplicationGateway } from "../../../app/context-types.ts";
import { showConfirmDialog } from "../../../components/confirm-dialog.ts";
import { BROWSER_PANEL_TOGGLE_EVENT } from "../../../components/panel-toggle-contract.ts";
import { registerBrowserEnglish } from "../../../i18n/locales/en-browser.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import { ComposerQuestionDock } from "./chat-composer-question.tsx";
import type { QuestionPanelProps } from "./chat-question-types.ts";

registerEnglishCatalog(registerBrowserEnglish);

const labels = {
  email: ["browser.signInEmail", "browser.showEmail", "browser.hideEmail"],
  phone: ["browser.signInPhone", "browser.showPhone", "browser.hidePhone"],
  organization: [
    "browser.signInOrganization",
    "browser.showOrganization",
    "browser.hideOrganization",
  ],
  username: ["browser.signInUsername", "browser.showAccount", "browser.hideAccount"],
  password: ["browser.signInPassword", "browser.showPassword", "browser.hidePassword"],
  code: ["browser.signInCode", "browser.showCode", "browser.hideCode"],
} as const;
type Form = {
  id: string;
  origin?: string;
  fields?: (keyof typeof labels)[];
  publicKey?: string;
  recording?: boolean;
};

async function seal(form: Form, answers: Record<string, string[]>) {
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: form.publicKey, e: "AQAB" },
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );
  const encoder = new TextEncoder();
  return Promise.all(
    (form.fields ?? []).map(async (field) => {
      const value = answers[field]?.[0];
      if (!value) {
        throw new Error("Missing answer");
      }
      const bytes = await crypto.subtle.encrypt(
        { name: "RSA-OAEP", label: encoder.encode(field) },
        key,
        encoder.encode(value),
      );
      return btoa(String.fromCharCode(...new Uint8Array(bytes)));
    }),
  );
}

export function BrowserSignIn(props: {
  client: GatewayBrowserClient;
  source: ApplicationGateway;
  sessionKey: string;
}) {
  const [panel, setPanel] = createSignal<QuestionPanelProps | null>(null);
  onSettled(() => {
    const { client, sessionKey, source } = props;
    let revision = 0;
    let activeId: string | undefined;
    const drafts: QuestionPanelProps["model"]["drafts"] = new Map();
    let ended: Set<string> | undefined;
    const request = (method: string, path: string, body?: unknown) =>
      client.request<{ form: Form | null }>("browser.request", {
        method,
        path,
        tabScope: { sessionKey },
        ...(body ? { body } : {}),
      });
    function display(form: Form | null, problem?: "submit" | "notify" | "retry") {
      drafts.clear();
      activeId = form?.id;
      const version = ++revision;
      if (!form) {
        setPanel(null);
        return;
      }
      const current = () =>
        version === revision &&
        source.snapshot.client === client &&
        source.snapshot.phase === "connected";
      const { id, origin } = form;
      const fields =
        globalThis.isSecureContext && form.publicKey && origin ? form.fields : undefined;
      const open = () => {
        if (!current()) {
          return;
        }
        if (fields) {
          display({ id });
        }
        window.dispatchEvent(
          new CustomEvent(BROWSER_PANEL_TOGGLE_EVENT, { detail: { open: true, sessionKey } }),
        );
      };
      const cancel = async () => {
        if (!current()) {
          return;
        }
        if (
          !(await showConfirmDialog({
            title: t("browser.cancelSignInTitle"),
            message: t("browser.cancelSignInMessage"),
            confirmLabel: t("browser.cancelSignIn"),
            cancelLabel: t("browser.keepSigningIn"),
            canConfirm: current,
          }))
        ) {
          return;
        }
        if (!current()) {
          return;
        }
        try {
          await request("DELETE", "/login", { id });
          if (current()) {
            display(null);
          }
        } catch {
          if (current()) {
            display({ id }, "notify");
          }
        }
      };
      const title =
        fields && origin
          ? t("browser.signInTo", { site: origin })
          : form.recording
            ? t("browser.signInRecording")
            : problem === "submit"
              ? t("browser.signInUnconfirmed")
              : problem === "notify"
                ? t("browser.signInNotifyFailed")
                : t("browser.signInInTab");
      setPanel({
        model: {
          requestKey: id + "-" + version,
          title,
          drafts,
          disabled: false,
          collapsed: false,
          autoFocus: false,
          notice: problem === "retry" ? t("browser.signInRetry") : undefined,
          questions: fields
            ? fields.map((field) => ({
                questionId: field,
                header: t(labels[field][0]),
                visibilityLabels: { show: t(labels[field][1]), hide: t(labels[field][2]) },
                question: "",
                options: [],
                isSecret: true,
              }))
            : [{ questionId: "continue", header: "", question: "", options: [], allowEmpty: true }],
        },
        layout: fields ? "fields" : "action",
        submitLabel: t(
          fields ? "chat.runControls.send" : form.recording ? "common.retry" : "browser.signInOpen",
        ),
        skipLabel: t("common.cancel"),
        alternative: fields ? { label: t("browser.signInOpen"), run: open } : undefined,
        onSkip: cancel,
        onSubmit: async (answers) => {
          if (!current()) {
            return;
          }
          if (form.recording) {
            await read();
            return;
          }
          if (!fields) {
            open();
            return;
          }
          drafts.clear();
          try {
            const sealed = await seal(form, answers);
            if (!current()) {
              return;
            }
            const response = await request("POST", "/login/form", { id, answers: sealed });
            if (current()) {
              const next = response.form?.fields;
              const repeated =
                next?.length === fields.length &&
                next.every((field, index) => field === fields[index]);
              display(response.form, repeated ? "retry" : undefined);
            }
          } catch {
            if (current()) {
              display({ id }, "submit");
            }
          }
        },
      });
    }
    async function read() {
      const version = ++revision;
      const ignored = new Set<string>();
      ended = ignored;
      try {
        const response = await request("GET", "/login/form");
        if (version === revision) {
          display(response.form && !ignored.has(response.form.id) ? response.form : null);
        }
      } catch {
        if (version === revision) {
          display(null);
        }
      } finally {
        if (ended === ignored) {
          ended = undefined;
        }
      }
    }
    const stop = source.subscribeEvents(({ event, payload }) => {
      if (
        event === "plugin.browser.login_requested" &&
        typeof payload === "string" &&
        areUiSessionKeysEquivalent(payload, sessionKey)
      ) {
        void read();
      } else if (event === "plugin.browser.login_ended" && typeof payload === "string") {
        ended?.add(payload);
        if (activeId === payload) {
          display(null);
        }
      }
    });
    void read();
    return () => {
      revision++;
      stop();
      drafts.clear();
    };
  });
  return <ComposerQuestionDock panel={panel()} />;
}
