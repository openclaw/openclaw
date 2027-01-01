import type {
  NativeComposerEdit,
  NativeComposerHistory,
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

function isStandaloneInsertion(inputType: string) {
  return inputType !== "insertText" && inputType?.startsWith("insert");
}

type NativeStep = NativeComposerHistory["applied"][number];
const maxHistorySteps = 32;
const maxHistoryCharacters = 512 * 1024;

function retainStep(steps: NativeStep[], step: NativeStep) {
  steps.push(step);
  let characters = 0;
  const cutoff = steps.findLastIndex(({ before, after }, index) => {
    characters += before.value.length + after.value.length;
    return steps.length - index > maxHistorySteps || characters > maxHistoryCharacters;
  });
  if (cutoff >= 0) {
    steps.splice(0, Math.min(cutoff + 1, steps.length - 1));
  }
}

function recordUndo({ applied, redo }: NativeComposerHistory, reverted: NativeStep) {
  const last = applied.at(-1);
  const restored = reverted.before.value;
  const boundary = applied.findLastIndex(
    ({ before, after }) => before.value === restored || after.value === restored,
  );
  if (boundary >= 0) {
    applied.length = applied[boundary]?.after.value === restored ? boundary + 1 : boundary;
  } else if (last?.after.value === reverted.after.value) {
    applied.pop();
  }
  retainStep(
    redo,
    last?.before.value === restored && last.after.value === reverted.after.value ? last : reverted,
  );
}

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
    let group:
      | { inputType: string; origin: NonNullable<typeof entryHistory>; end: number }
      | undefined;
    let startsGroup = false;
    let pasteOrigin: (NativeComposerHistory & { hasUrl: boolean }) | undefined;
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
          editing,
          previousInput,
          pasteOrigin?.hasUrl ? pasteOrigin : undefined,
          group?.origin,
        );
        if (editor) {
          entryHistory = previousInput = group = undefined;
          pasteOrigin = undefined;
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
    function hasCompletedSkill() {
      return skillProbe?.hasReferences(editing?.kind === "type" ? editing.value : undefined);
    }
    function recordInput(event: Pick<InputEvent, "inputType">) {
      editing =
        event.inputType === "insertText"
          ? { kind: "type", value: node.value }
          : event.inputType?.startsWith("delete")
            ? { kind: "delete", value: node.value }
            : undefined;
      previousInput = entryHistory;
      const prior = group;
      const continues = prior && prior.inputType === event.inputType && !startsGroup;
      const origin = continues ? prior.origin : previousInput;
      group =
        editing && origin
          ? { inputType: event.inputType, origin, end: node.selectionStart }
          : undefined;
      startsGroup = false;
      const hasUrl = webScheme.test(node.value);
      if (hasUrl || !hasCompletedSkill()) {
        entryHistory = snapshot();
        if (
          previousInput &&
          event.inputType === "historyUndo" &&
          (pasteOrigin || (prior && hasUrl))
        ) {
          pasteOrigin ??= { applied: [], redo: [], hasUrl };
          recordUndo(pasteOrigin, {
            inputType: prior?.inputType ?? event.inputType,
            before: entryHistory,
            after: previousInput,
          });
        } else {
          const redo = event.inputType === "historyRedo" ? pasteOrigin?.redo.pop() : undefined;
          if (
            !redo &&
            pasteOrigin &&
            !pasteOrigin.hasUrl &&
            hasUrl &&
            event.inputType !== "insertFromPaste" &&
            pasteOrigin.applied.some(({ after }) => webScheme.test(after.value))
          ) {
            pasteOrigin = undefined;
          } else if (!redo && pasteOrigin) {
            pasteOrigin.redo.length = 0;
          }
          if (
            previousInput &&
            !event.inputType?.startsWith("history") &&
            !continues &&
            prior &&
            prior.origin.value !== previousInput.value
          ) {
            pasteOrigin ??= { applied: [], redo: [], hasUrl };
            const last = pasteOrigin.applied.at(-1);
            if (
              prior.inputType.startsWith("delete") &&
              last?.inputType === "insertText" &&
              last.after.value === prior.origin.value &&
              last.before.value === previousInput.value
            ) {
              pasteOrigin.applied.pop();
            } else {
              retainStep(pasteOrigin.applied, {
                inputType: prior.inputType,
                before: prior.origin,
                after: previousInput,
              });
            }
          }
          if (
            pasteOrigin &&
            redo &&
            redo.before.value === previousInput?.value &&
            redo.after.value === entryHistory.value
          ) {
            retainStep(pasteOrigin.applied, redo);
          } else if (previousInput && (isStandaloneInsertion(event.inputType) || redo)) {
            pasteOrigin ??= { applied: [], redo: [], hasUrl };
            retainStep(pasteOrigin.applied, {
              inputType: event.inputType,
              before: previousInput,
              after: entryHistory,
            });
          }
        }
      }
      if (pasteOrigin) {
        pasteOrigin.hasUrl = hasUrl;
      }
      return hasUrl;
    }
    listen(
      node,
      "input",
      (event) => {
        if (!composing) {
          skillProbe?.input(event);
          checkActivation(recordInput(event));
        }
      },
      { capture: true, signal: native.signal },
    );
    function requestActivation() {
      checkActivation(webScheme.test(node.value));
    }
    function checkActivation(hasUrl: boolean) {
      if (editor) {
        editor.sync();
      } else if (!composing) {
        const value = node.value;
        const slashSkill = value.trimStart().startsWith("/s_");
        if (
          mentions().length ||
          value.includes("/chat?session=") ||
          hasUrl ||
          (skillProbe && slashSkill) ||
          hasCompletedSkill()
        ) {
          void activate();
        } else if (!skillProbe && (value.includes("$") || slashSkill)) {
          void skillsLoader.load().catch(() => undefined);
        }
      }
    }
    const stopActivation = registerComposerActivation(node, {
      request: () => {
        if (entryHistory?.value !== node.value) {
          group = undefined;
          startsGroup = false;
          if (pasteOrigin) {
            entryHistory = previousInput = pasteOrigin = undefined;
            editing = undefined;
          }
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
        startsGroup =
          !composing &&
          (event.inputType === "insertText" || event.inputType?.startsWith("delete")) &&
          (group?.inputType !== event.inputType ||
            node.selectionStart !== group.end ||
            node.selectionStart !== node.selectionEnd);
        if (startsGroup || (!composing && isStandaloneInsertion(event.inputType))) {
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
        entryHistory = snapshot();
        composing = true;
      },
      { signal: native.signal },
    );
    listen(
      node,
      "compositionend",
      () => {
        composing = false;
        if (entryHistory?.value !== node.value) {
          recordInput({ inputType: "insertCompositionText" });
        }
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
