import { t } from "../../i18n/index.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { showToast } from "../../lib/toast.ts";

type SaveState = { busy: boolean; error: string | null; notice: string | null };

export class CloudWorkerConfigSave {
  readonly state: SaveState = { busy: false, error: null, notice: null };
  private readonly refusals = new Map<string, AbortController>();

  constructor(private readonly notify: () => void) {}

  update(patch: Partial<SaveState>) {
    Object.assign(this.state, patch);
    this.notify();
  }

  dismissRefusal(key: string) {
    this.refusals.get(key)?.abort();
  }

  dismissRefusals() {
    for (const refusal of this.refusals.values()) {
      refusal.abort();
    }
  }

  async save(
    runtimeConfig: RuntimeConfigCapability,
    isCurrent: () => boolean,
    options: {
      build: (
        base: Readonly<Record<string, unknown>>,
      ) => { patch: Record<string, unknown>; replacePaths?: string[] } | { error: string };
      note: string;
      refusalKey?: string;
      canDispatch: () => boolean;
      canPresent: () => boolean;
      failed: () => string;
      notStarted: () => string;
      success: () => string;
    },
  ): Promise<boolean> {
    this.update({ busy: true, error: null, notice: null });
    let pending = true;
    let refusedBeforeStart = false;
    // Only the attempt this editor dispatches has its own notice beside the
    // control. A later Settings Retry replays the builder without that
    // callback, so the shared Saved status has to speak for it.
    let ownNotice = true;
    const refusalKey = options.refusalKey ?? options.note;
    try {
      const patched = await runtimeConfig.patchFromSnapshot((base) => {
        const built = options.build(base);
        if ("error" in built) {
          return { error: t(`cloudWorkersPage.errors.${built.error}`) };
        }
        if (pending && isCurrent() && options.canPresent()) {
          this.dismissRefusal(refusalKey);
        }
        const suppressSavedNotice = ownNotice;
        ownNotice = false;
        return {
          options: {
            raw: built.patch,
            ...(built.replacePaths ? { replacePaths: built.replacePaths } : {}),
            note: options.note,
            suppressSavedNotice,
            canDispatch: options.canDispatch,
            reportStartRefusal: () => {
              if (!pending) {
                return false;
              }
              refusedBeforeStart = true;
              if (isCurrent() && options.canPresent()) {
                const controller = new AbortController();
                this.refusals.set(refusalKey, controller);
                showToast({
                  severity: "error",
                  message: options.notStarted(),
                  dedupeKey: refusalKey,
                  signal: controller.signal,
                  onDismiss: () => {
                    if (this.refusals.get(refusalKey) === controller) {
                      this.refusals.delete(refusalKey);
                    }
                  },
                });
              }
              return true;
            },
          },
        };
      });
      if (!isCurrent()) {
        return false;
      }
      if (!patched) {
        if (!refusedBeforeStart) {
          this.update({ error: runtimeConfig.state.lastError ?? options.failed() });
        }
        return false;
      }
      this.update({ notice: options.success() });
      return true;
    } catch (error) {
      if (isCurrent()) {
        this.update({ error: formatUiError(error) });
      }
      return false;
    } finally {
      pending = false;
      if (isCurrent()) {
        this.update({ busy: false });
      }
    }
  }
}
