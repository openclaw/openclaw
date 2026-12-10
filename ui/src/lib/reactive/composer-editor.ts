import type { MentionAgentSource } from "../../pages/chat/components/chat-composer-mention-menu-state.ts";
import type { HumanMention } from "../chat/chat-types.ts";
import { HUMAN_MENTION_CLIPBOARD_TYPE, readHumanMentions } from "../chat/human-mentions.ts";
import { registerComposerActivation } from "../composer-input.ts";
import { createIdleImport } from "../idle-import.ts";
import { useOptionalApplication } from "./context.ts";
import { elementRef } from "./element-ref.ts";
import { listen } from "./listener.ts";

type ReferenceComposerFeature =
  typeof import("../../pages/chat/components/composer-editor-references.ts");

export function createReferenceComposerBinding(
  getMentions: () => readonly HumanMention[],
  avatarUrls?: ReadonlyMap<string, string>,
  getAgentSource?: () => MentionAgentSource | undefined,
) {
  const application = useOptionalApplication();
  return elementRef<HTMLTextAreaElement>((node) => {
    const native = new AbortController();
    let composing = false;
    let editingSkillValue: string | undefined;
    let entryHistory:
      | import("../../pages/chat/components/composer-editor-mentions.tsx").ComposerMentionSnapshot
      | undefined;
    let previousInput: typeof entryHistory;
    const loader = createIdleImport(
      () => import("../../pages/chat/components/composer-editor-references.ts"),
    );
    let editor: ReturnType<ReferenceComposerFeature["mountReferenceComposerEditor"]>;
    let skillProbe:
      | ReturnType<typeof import("../chat/skill-references.ts").createNativeSkillProbe>
      | undefined;
    const skillsLoader = createIdleImport(
      () => import("../chat/skill-references.ts"),
      (module) => {
        skillProbe = module.createNativeSkillProbe(node, requestActivation, native.signal);
        requestActivation();
      },
    );
    let agentProbe: typeof import("../chat/agent-references.ts") | undefined;
    const agentsLoader = createIdleImport(
      () => import("../chat/agent-references.ts"),
      (module) => {
        agentProbe = module;
        requestActivation();
      },
    );
    // Agent tokens are plain text until the roster says one is real, so loading the parser
    // waits for an `@` in a draft that could use it.
    function mayHaveAgentChips() {
      const source = getAgentSource?.();
      if (!source || !node.value.includes("@")) {
        return false;
      }
      if (!agentProbe) {
        void agentsLoader.load().catch(() => undefined);
        return false;
      }
      return agentProbe
        .readAgentReferences(node.value, source.agents, {
          selfAgentId: source.selfAgentId,
          pluginIds: source.pluginIds,
        })
        .some(
          ({ start, end }) =>
            editingSkillValue !== node.value ||
            !(start < node.selectionStart && node.selectionStart <= end),
        );
    }
    const mentions = () => readHumanMentions(node.value, getMentions()) ?? [];
    function mount(feature: ReferenceComposerFeature, reason?: "transfer" | "completion") {
      if (!native.signal.aborted && !composing) {
        editor = feature.mountReferenceComposerEditor(
          node,
          getMentions,
          application,
          entryHistory,
          avatarUrls,
          reason,
          editingSkillValue,
          previousInput,
          getAgentSource,
        );
        if (editor) {
          entryHistory = previousInput = undefined;
          editingSkillValue = undefined;
          native.abort();
          skillsLoader.dispose();
          agentsLoader.dispose();
          skillProbe?.dispose();
          skillProbe = undefined;
        }
      }
      return editor !== undefined;
    }
    async function activate(reason?: "transfer") {
      try {
        mount(await loader.load(), reason);
      } catch {}
    }
    const snapshot = () => ({
      value: node.value,
      mentions: mentions(),
      selection: {
        start: node.selectionStart,
        end: node.selectionEnd,
        direction: node.selectionDirection,
      },
    });
    listen(
      node,
      "focus",
      () => {
        if (!composing && !mentions().length) {
          entryHistory = snapshot();
          previousInput = undefined;
        }
      },
      { signal: native.signal },
    );
    listen(
      node,
      "input",
      (event) => {
        if (!composing) {
          skillProbe?.input(event);
          editingSkillValue = event.inputType === "insertText" ? node.value : undefined;
          previousInput = entryHistory;
          if (!skillProbe?.hasReferences()) {
            entryHistory = snapshot();
          }
          requestActivation();
        }
      },
      { capture: true, signal: native.signal },
    );
    function requestActivation() {
      if (editor) {
        editor.sync();
      } else if (!composing) {
        const slashSkill = node.value.trimStart().startsWith("/s_");
        if (
          mentions().length ||
          node.value.includes("/chat?session=") ||
          (skillProbe && slashSkill) ||
          skillProbe?.hasReferences(editingSkillValue) ||
          mayHaveAgentChips()
        ) {
          void activate();
        } else if (!skillProbe && (node.value.includes("$") || slashSkill)) {
          void skillsLoader.load().catch(() => undefined);
        }
      }
    }
    const stopActivation = registerComposerActivation(node, {
      request: requestActivation,
      prepare: async () => {
        const feature = await loader.load();
        return () => mount(feature, "completion");
      },
    });
    const observer = new MutationObserver(requestActivation);
    observer.observe(node, { attributes: true });
    type Transfer = { text: string; raw: string };
    const readTransfer = (data: DataTransfer | null): Transfer | undefined => {
      const raw = data && !data.files.length && data.getData(HUMAN_MENTION_CLIPBOARD_TYPE);
      return raw ? { text: data.getData("text/plain"), raw } : undefined;
    };
    async function transfer(event: Event, copied: Transfer | undefined, drop: boolean) {
      if (!copied || composing || event.defaultPrevented || node.disabled || node.readOnly) {
        return;
      }
      event.preventDefault();
      await activate("transfer");
      if (editor) {
        editor.transfer(copied.text, copied.raw, drop);
      } else if (!native.signal.aborted) {
        node.setRangeText(copied.text, node.selectionStart, node.selectionEnd, "end");
        node.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: drop ? "insertFromDrop" : "insertFromPaste",
            data: null,
          }),
        );
      }
    }
    listen(
      node,
      "paste",
      (event) => void transfer(event, readTransfer(event.clipboardData), false),
      { signal: native.signal },
    );
    let dropped: Transfer | undefined;
    listen(
      node,
      "drop",
      (event) => {
        dropped = readTransfer(event.dataTransfer);
      },
      { signal: native.signal },
    );
    listen(
      node,
      "beforeinput",
      (event) => {
        skillProbe?.beforeInput(event);
        const copied = dropped;
        dropped = undefined;
        if (event.inputType === "insertFromDrop") {
          void transfer(event, copied, true);
        }
      },
      { signal: native.signal },
    );
    listen(
      node,
      "compositionstart",
      () => {
        composing = true;
      },
      { signal: native.signal },
    );
    listen(
      node,
      "compositionend",
      () => {
        composing = false;
        entryHistory = snapshot();
        requestAnimationFrame(() => {
          if (!native.signal.aborted) {
            requestActivation();
          }
        });
      },
      { signal: native.signal },
    );
    requestActivation();
    return () => {
      native.abort();
      stopActivation();
      observer.disconnect();
      editor?.destroy();
      loader.dispose();
      skillsLoader.dispose();
      skillProbe?.dispose();
    };
  });
}
