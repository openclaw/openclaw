import type {
  SkillsLibraryActivateParams,
  SkillsLibraryActivateResult,
  SkillsLibraryListResult,
  SkillsLibraryReadResult,
} from "../../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerSessionSkillLibraryEnglish } from "../../i18n/locales/en-session-skill-library.ts";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { revalidateChatMetadata } from "../../lib/chat/chat-metadata-store.ts";
import { invalidateSessionSlashCommands } from "../../lib/chat/slash-command-catalog.ts";
import { formatUiError } from "../../lib/format-error.ts";

registerSessionSkillLibraryEnglish();

export type LibrarySessionTarget = {
  client: GatewayBrowserClient;
  connectionEpoch: number;
  sessionKey: string;
  agentId: string;
  isCurrent: () => boolean;
};
export type ComposerLibraryProps = {
  result: SkillsLibraryListResult | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  canWrite: boolean;
  onReload: () => void;
  onRead: (skillId: string, revision: string) => void;
  onActivate: (
    action: SkillsLibraryActivateParams["action"],
    skillId?: string,
    revision?: string,
  ) => void;
};

/** One active session owns these pins; the viewer's general library never supplies selections. */
export class ComposerLibrarySession {
  result: SkillsLibraryListResult | null = null;
  loading = false;
  busy = false;
  error: string | null = null;
  read: SkillsLibraryReadResult | null = null;
  selectedFile = "SKILL.md";
  private target: LibrarySessionTarget | null = null;
  private readOwner: object | null = null;
  private selectionPresentation: { result: SkillsLibraryListResult; pending: boolean } | null =
    null;

  constructor(private readonly notify: () => void) {}

  get displayResult() {
    return this.selectionPresentation?.result ?? this.result;
  }

  get actionsBlocked() {
    // A receipt preserves visible pins, but only the current list admits another action.
    return this.busy || Boolean(this.selectionPresentation && !this.result);
  }

  synchronize(target: LibrarySessionTarget | null) {
    const previous = this.target;
    if (
      previous?.client === target?.client &&
      previous?.connectionEpoch === target?.connectionEpoch &&
      previous?.sessionKey === target?.sessionKey &&
      previous?.agentId === target?.agentId
    ) {
      return;
    }
    this.target = target;
    this.result = null;
    this.selectionPresentation = null;
    this.loading = false;
    this.busy = false;
    this.error = null;
    this.closeRead();
  }
  private current(target: LibrarySessionTarget) {
    return this.target === target && target.isCurrent();
  }
  private finish(target: LibrarySessionTarget, flag: "loading" | "busy") {
    if (this.current(target)) {
      this[flag] = false;
      this.notify();
    }
  }
  closeRead() {
    this.readOwner = null;
    this.read = null;
    this.selectedFile = "SKILL.md";
  }

  async load(force = false) {
    const target = this.target;
    if (
      !target ||
      !this.current(target) ||
      this.loading ||
      this.selectionPresentation?.pending ||
      (this.result && !force)
    ) {
      return;
    }
    this.loading = true;
    this.error = null;
    this.notify();
    try {
      const result = await target.client.request<SkillsLibraryListResult>("skills.library.list", {
        sessionKey: target.sessionKey,
      });
      if (this.current(target)) {
        this.result = result;
        this.selectionPresentation = null;
      }
    } catch (error) {
      if (this.current(target)) {
        this.error = formatUiError(error);
      }
    } finally {
      this.finish(target, "loading");
    }
  }

  async openRead(skillId: string, revision: string) {
    const target = this.target;
    if (!target || !this.current(target) || this.actionsBlocked || this.loading) {
      return;
    }
    const owner = {};
    this.readOwner = owner;
    this.error = null;
    this.busy = true;
    this.notify();
    try {
      const read = await target.client.request<SkillsLibraryReadResult>("skills.library.read", {
        sessionKey: target.sessionKey,
        skillId,
        revision,
      });
      if (this.current(target) && this.readOwner === owner) {
        this.read = read;
        this.selectedFile = "SKILL.md";
      }
    } catch (error) {
      if (this.current(target) && this.readOwner === owner) {
        this.error = formatUiError(error);
      }
    } finally {
      this.finish(target, "busy");
    }
  }

  async activate(
    action: SkillsLibraryActivateParams["action"],
    skillId?: string,
    revision?: string,
  ): Promise<string | null> {
    const target = this.target;
    if (!target || !this.current(target) || this.actionsBlocked || this.loading) {
      return null;
    }
    const held = this.result;
    const session = held?.session;
    const attach =
      action === "attach"
        ? session?.attachable.find(
            (entry) => entry.skillId === skillId && entry.revision === revision,
          )
        : undefined;
    const detach =
      action === "detach" && session?.selections.some((pin) => pin.skillId === skillId);
    if (held && session && (attach || detach)) {
      this.selectionPresentation = {
        pending: true,
        result: {
          ...held,
          session: {
            ...session,
            selections: attach
              ? [...session.selections, attach]
              : session.selections.filter((pin) => pin.skillId !== skillId),
          },
        },
      };
    }
    this.busy = true;
    this.error = null;
    this.notify();
    try {
      const accepted = await target.client.request<SkillsLibraryActivateResult>(
        "skills.library.activate",
        {
          action,
          sessionKey: target.sessionKey,
          ...(skillId ? { skillId } : {}),
          ...(revision ? { revision } : {}),
        },
      );
      if (!this.current(target)) {
        return null;
      }
      if (
        held &&
        session &&
        this.selectionPresentation?.pending &&
        accepted.sessionKey === session.sessionKey
      ) {
        // The receipt owns membership and exact revisions. Reuse labels only for known revisions.
        const known = [...session.selections, ...session.attachable];
        const selectedIds = new Set(accepted.selections.map((pin) => pin.skillId));
        this.selectionPresentation = {
          pending: false,
          result: {
            ...held,
            session: {
              ...session,
              selections: accepted.selections.map((pin) => {
                const display = known.find(
                  (entry) => entry.skillId === pin.skillId && entry.revision === pin.revision,
                );
                return {
                  skillId: pin.skillId,
                  name: pin.name,
                  revision: pin.revision,
                  ownerProfileId: pin.ownerProfileId,
                  slug: display?.slug ?? pin.name,
                  description: display?.description ?? "",
                  ownerLabel: display?.ownerLabel ?? "",
                };
              }),
              attachable: held.entries.filter((entry) => !selectedIds.has(entry.skillId)),
            },
          },
        };
      } else {
        this.selectionPresentation = null;
      }
      this.result = null;
      this.closeRead();
      // Both catalog owners must retire their previous pins after an explicit activation.
      const scope = { agentId: target.agentId, sessionKey: target.sessionKey };
      invalidateSessionSlashCommands(target.client, scope);
      invalidateChatMetadataStore(target.client, scope);
      await Promise.all([this.load(), revalidateChatMetadata(target.client, scope)]);
      return this.current(target) && !this.error ? t("skillLibrary.session.queued") : null;
    } catch (error) {
      if (this.current(target)) {
        this.error = formatUiError(error);
      }
      return null;
    } finally {
      if (this.current(target) && this.selectionPresentation?.pending) {
        this.selectionPresentation = null;
      }
      this.finish(target, "busy");
    }
  }
}
