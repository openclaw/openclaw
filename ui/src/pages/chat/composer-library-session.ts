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
  canRead: (skillId: string) => boolean;
  onReload: () => void;
  onRead: (skillId: string, revision: string) => void;
  onActivate: (
    action: SkillsLibraryActivateParams["action"],
    skillId: string,
    revision?: string,
  ) => void;
};

/** One active session owns these pins; the viewer's general library never supplies selections. */
export class ComposerLibrarySession {
  result: SkillsLibraryListResult | null = null;
  loading = false;
  private changingSkillId: string | null = null;
  error: string | null = null;
  read: SkillsLibraryReadResult | null = null;
  selectedFile = "SKILL.md";
  private target: LibrarySessionTarget | null = null;
  private readOwner: { skillId: string; revision: string } | null = null;

  get busy() {
    return this.changingSkillId !== null || this.readOwner !== null;
  }

  canRead(skillId: string) {
    return !this.loading && !this.readOwner && this.changingSkillId !== skillId;
  }

  constructor(private readonly notify: () => void) {}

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
    this.loading = false;
    this.changingSkillId = null;
    this.error = null;
    this.closeRead();
  }
  private current(target: LibrarySessionTarget) {
    return this.target === target && target.isCurrent();
  }
  closeRead() {
    this.readOwner = null;
    this.read = null;
    this.selectedFile = "SKILL.md";
  }

  async load(force = false) {
    const target = this.target;
    if (!target || !this.current(target) || this.loading || (this.result && !force)) {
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
      }
    } catch (error) {
      if (this.current(target)) {
        this.error = formatUiError(error);
      }
    } finally {
      if (this.current(target)) {
        this.loading = false;
        this.notify();
      }
    }
  }

  async openRead(skillId: string, revision: string) {
    const target = this.target;
    if (!target || !this.current(target) || !this.canRead(skillId)) {
      return;
    }
    const owner = { skillId, revision };
    this.readOwner = owner;
    this.error = null;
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
      if (this.current(target) && this.readOwner === owner) {
        this.readOwner = null;
        this.notify();
      }
    }
  }

  async activate(
    action: SkillsLibraryActivateParams["action"],
    skillId: string,
    revision?: string,
  ): Promise<string | null> {
    const target = this.target;
    if (!target || !this.current(target) || this.busy || this.loading) {
      return null;
    }
    this.changingSkillId = skillId;
    this.error = null;
    this.notify();
    try {
      const updated = await target.client.request<SkillsLibraryActivateResult>(
        "skills.library.activate",
        {
          action,
          sessionKey: target.sessionKey,
          skillId,
          ...(revision ? { revision } : {}),
        },
      );
      if (!this.current(target)) {
        return null;
      }
      this.result = null;
      const reader = this.readOwner ?? this.read?.entry;
      if (
        reader &&
        !updated.selections.some(
          (pin) => pin.skillId === reader.skillId && pin.revision === reader.revision,
        )
      ) {
        this.closeRead();
      }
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
      if (this.current(target)) {
        this.changingSkillId = null;
        this.notify();
      }
    }
  }
}
