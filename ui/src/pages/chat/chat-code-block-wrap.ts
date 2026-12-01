import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { ApplicationContext } from "../../app/context-types.ts";
import { invalidateUserPreferences, saveUserPreferences } from "../../app/user-prefs-cache.ts";
import { loadUserPreferences } from "../../app/user-prefs-request.ts";
import type { MarkdownBlocks } from "../../components/markdown-blocks-owner.ts";
import { applyMarkdownCodeBlockWrap } from "../../components/markdown-code-blocks.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";

const key = "ui.chatCodeBlockWrap";

export function bindChatCodeBlockWrap(
  gateway: ApplicationContext["gateway"],
  blocks: MarkdownBlocks,
) {
  let displayedWrap = false;
  function apply(value: boolean) {
    if (displayedWrap === value) {
      return;
    }
    displayedWrap = value;
    blocks.applyCodeBlockWrap(value);
  }
  function profile() {
    const { client, selfUser, phase } = gateway.snapshot;
    return client && selfUser?.id && phase === "connected"
      ? { client, id: selfUser.id, generation: client.connectionGeneration }
      : undefined;
  }
  type Profile = NonNullable<ReturnType<typeof profile>>;
  let current: Profile | undefined;
  let saving: Profile | undefined;
  let readRevision = 0;
  const matches = (a: Profile | undefined, b: Profile | undefined) =>
    a?.client === b?.client && a?.id === b?.id && a?.generation === b?.generation;
  const owns = (target: Profile) => current === target && matches(target, profile());
  async function read(target: Profile) {
    const revision = ++readRevision;
    try {
      const result = await loadUserPreferences(target.client, target.id, { keys: [key] });
      const value = result.status === "ok" ? result.entries[key] : undefined;
      if (owns(target) && revision === readRevision) {
        apply(value === true);
      }
    } catch {
      // Keep the last visible choice on a read failure; the default is unwrapped.
    }
  }
  function update() {
    const target = profile();
    if (!matches(current, target)) {
      current = target;
      apply(false);
      if (target) {
        void read(target);
      }
    }
  }
  const stop = gateway.subscribe(update);
  const stopEvents = gateway.subscribeEvents((event) => {
    if (!current || event.event !== "users.prefs.changed") {
      return;
    }
    const keys = asOptionalRecord(event.payload)?.keys;
    if (Array.isArray(keys) && keys.includes(key)) {
      invalidateUserPreferences(current.client);
      void read(current);
    }
  });
  update();
  async function save(target: Profile, wrapped: boolean) {
    try {
      const result = await saveUserPreferences(target.client, { entries: { [key]: wrapped } });
      if (result.status !== "ok") {
        throw new Error(result.status);
      }
      if (owns(target)) {
        await read(target);
      }
    } catch (error) {
      if (owns(target)) {
        showToast({
          severity: "error",
          message: t("chat.codeBlock.saveWrapFailed"),
          detail: error,
        });
      }
    } finally {
      if (saving === target) {
        saving = undefined;
      }
    }
  }
  return {
    sync(wrapper: HTMLElement) {
      if (displayedWrap) {
        applyMarkdownCodeBlockWrap(wrapper, true);
      }
    },
    change(wrapped: boolean) {
      const target = current;
      if (
        !target ||
        !canCallGatewayMethod(gateway.snapshot, "users.prefs.set", "operator.read", {
          requireAdvertisement: false,
        })
      ) {
        return false;
      }
      if (owns(target) && saving !== target) {
        saving = target;
        void save(target, wrapped);
      }
      return true;
    },
    dispose() {
      current = undefined;
      stop();
      stopEvents();
    },
  };
}
