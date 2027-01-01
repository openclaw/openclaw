import type {
  NativeComposerEdit,
  NativeComposerPaste,
} from "../../pages/chat/components/composer-editor-references.ts";
import type { HumanMention } from "../chat/chat-types.ts";
import { HUMAN_MENTION_CLIPBOARD_TYPE, readHumanMentions } from "../chat/human-mentions.ts";
import { registerComposerActivation } from "../composer-input.ts";
import { createIdleImport } from "../idle-import.ts";
import { useOptionalApplication } from "./context.ts";
import { elementRef } from "./element-ref.ts";
import { listen } from "./listener.ts";

type ReferenceComposerFeature =
  typeof import("../../pages/chat/components/composer-editor-references.ts");

const webScheme = /https?:\/\//iu;

export function createReferenceComposerBinding(
  getMentions: () => readonly HumanMention[],
  avatarUrls?: ReadonlyMap<string, string>,
) {
  const application = useOptionalApplication();
  return elementRef<HTMLTextAreaElement>((node) => {
    const native = new AbortController();
    let composing = false;
    let editing: NativeComposerEdit | undefined;
    let entryHistory:
      | import("../../pages/chat/components/composer-editor-mentions.tsx").ComposerMentionSnapshot
      | undefined;
    let previousInput: typeof entryHistory;
    let pasteOrigin: NativeComposerPaste | undefined;
    const loader = createIdleImport(
      () => import("../../pages/chat/components/composer-editor-references.ts"),
    );
    let editor: ReturnType<ReferenceComposerFeature["mountReferenceComposerEditor"]>["editor"];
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
    const mentions = () => readHumanMentions(node.value, getMentions()) ?? [];
    function mount(feature: ReferenceComposerFeature, reason?: "transfer" | "completion") {
      if (!native.signal.aborted && !composing) {
        ({ editor, pasteOrigin } = feature.mountReferenceComposerEditor(
          node,
          getMentions,
          application,
          entryHistory,
          avatarUrls,
          reason,
          editing,
          previousInput,
          pasteOrigin,
        ));
        if (editor) {
          entryHistory = previousInput = undefined;
          editing = undefined;
          native.abort();
          skillsLoader.dispose();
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
          editing =
            event.inputType === "insertText"
              ? { kind: "type", value: node.value }
              : event.inputType?.startsWith("delete")
                ? { kind: "delete", value: node.value }
                : undefined;
          previousInput = entryHistory;
          if (!skillProbe?.hasReferences()) {
            entryHistory = snapshot();
            if (pasteOrigin && event.inputType === "historyUndo") {
              const { before, steps } = pasteOrigin;
              const restored = steps.findLastIndex((step) => step.value === node.value);
              if (restored >= 0) {
                steps.splice(restored + 1);
              } else if (before.value === node.value) {
                pasteOrigin = undefined;
              }
            } else if (
              previousInput &&
              (event.inputType === "insertFromPaste" ||
                (pasteOrigin && event.inputType === "historyRedo"))
            ) {
              if (!pasteOrigin) {
                pasteOrigin = { before: previousInput, steps: [entryHistory] };
              } else {
                const { steps } = pasteOrigin;
                if (steps.at(-1)?.value !== previousInput.value) {
                  steps.push(previousInput);
                }
                steps.push(entryHistory);
              }
            }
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
        const value = node.value;
        const slashSkill = value.trimStart().startsWith("/s_");
        const hasWebLink = webScheme.test(value);
        if (!hasWebLink) {
          pasteOrigin = undefined;
        }
        if (
          mentions().length ||
          value.includes("/chat?session=") ||
          hasWebLink ||
          (skillProbe && slashSkill) ||
          skillProbe?.hasReferences(editing?.kind === "type" ? editing.value : undefined)
        ) {
          void activate();
        } else if (!skillProbe && (value.includes("$") || slashSkill)) {
          void skillsLoader.load().catch(() => undefined);
        }
      }
    }
    const stopActivation = registerComposerActivation(node, {
      request: () => {
        if (pasteOrigin && entryHistory?.value !== node.value) {
          entryHistory = previousInput = pasteOrigin = undefined;
          editing = undefined;
        }
        requestActivation();
      },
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
        if (!composing && event.inputType === "insertFromPaste") {
          entryHistory = snapshot();
        }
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
