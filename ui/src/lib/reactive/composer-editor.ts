import type {
  NativeComposerEdit,
  NativeComposerStep,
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

function isGrouped(inputType: string) {
  return inputType === "insertText" || inputType?.startsWith("delete");
}

function isStandaloneInsertion(inputType: string) {
  return inputType !== "insertText" && inputType?.startsWith("insert");
}

const maxHistorySteps = 32;
const maxHistoryCharacters = 512 * 1024;

function retainStep(steps: NativeComposerStep[], step: NativeComposerStep) {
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

export function createReferenceComposerBinding(
  getMentions: () => readonly HumanMention[],
  avatarUrls?: ReadonlyMap<string, string>,
) {
  const application = useOptionalApplication();
  return elementRef<HTMLTextAreaElement>((node) => {
    const native = new AbortController();
    const { signal } = native;
    let composing = false;
    let editing: NativeComposerEdit | undefined;
    let entryHistory:
      | import("../../pages/chat/components/composer-editor-mentions.tsx").ComposerMentionSnapshot
      | undefined;
    let previousInput: typeof entryHistory;
    let pick: { next: string; before: ReturnType<typeof snapshot> } | undefined;
    let startsGroup = false;
    const journal: NativeComposerStep[] = [];
    const loader = createIdleImport(
      () => import("../../pages/chat/components/composer-editor-references.ts"),
    );
    let editor: ReturnType<ReferenceComposerFeature["mountReferenceComposerEditor"]>;
    let skillProbe:
      | ReturnType<typeof import("../chat/native-skill-probe.ts").createNativeSkillProbe>
      | undefined;
    const skillsLoader = createIdleImport(
      () => import("../chat/native-skill-probe.ts"),
      (module) => {
        skillProbe = module.createNativeSkillProbe(node, requestActivation, signal);
        requestActivation();
      },
    );
    const mentions = () => readHumanMentions(node.value, getMentions()) ?? [];
    function mount(feature: ReferenceComposerFeature, reason?: "transfer" | "completion") {
      if (!signal.aborted && !composing) {
        editor = feature.mountReferenceComposerEditor(
          node,
          getMentions,
          application,
          entryHistory,
          avatarUrls,
          reason,
          editing,
          previousInput,
          webScheme.test(node.value) || journal.at(-1)?.after.value === node.value
            ? journal
            : undefined,
        );
        if (editor) {
          pick = undefined;
          entryHistory = previousInput = undefined;
          journal.length = 0;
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
      { signal },
    );
    function hasCompletedSkill() {
      return skillProbe?.hasReferences(
        editing?.inputType === "insertText" ? editing.value : undefined,
      );
    }
    function recordInput(inputType: string, beforePick?: typeof entryHistory) {
      pick = undefined;
      previousInput = beforePick ?? entryHistory;
      const prior = editing;
      const continues = prior && prior.inputType === inputType && !startsGroup;
      editing = isGrouped(inputType)
        ? {
            inputType,
            value: node.value,
            origin: continues ? prior.origin : previousInput,
            end: node.selectionStart,
          }
        : undefined;
      startsGroup = false;
      const hasUrl = webScheme.test(node.value);
      if (beforePick || hasUrl || !hasCompletedSkill()) {
        entryHistory = snapshot();
        if (previousInput) {
          const history = inputType?.startsWith("history");
          if (
            !history &&
            !continues &&
            prior?.origin &&
            prior.origin.value !== previousInput.value
          ) {
            retainStep(journal, {
              inputType: prior.inputType,
              before: prior.origin,
              after: previousInput,
            });
          }
          if (history || isStandaloneInsertion(inputType)) {
            retainStep(journal, {
              inputType,
              before: previousInput,
              after: entryHistory,
              revertedType: prior?.inputType,
            });
          }
        }
      }
      return hasUrl;
    }
    listen(
      node,
      "input",
      (event) => {
        if (!composing) {
          skillProbe?.input(event);
          checkActivation(recordInput(event.inputType));
        }
      },
      { capture: true, signal },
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
      capturePick(next) {
        pick = { next, before: snapshot() };
      },
      request: () => {
        if (pick?.next === node.value) {
          recordInput("insertReplacementText", pick.before);
        } else if (entryHistory?.value !== node.value) {
          pick = undefined;
          editing = undefined;
          startsGroup = false;
          journal.length = 0;
          entryHistory = previousInput = undefined;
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
      } else if (!signal.aborted) {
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
      { signal },
    );
    let dropped: Transfer | undefined;
    listen(
      node,
      "drop",
      (event) => {
        dropped = readTransfer(event.dataTransfer);
      },
      { signal },
    );
    listen(
      node,
      "beforeinput",
      (event) => {
        skillProbe?.beforeInput(event);
        startsGroup =
          !composing &&
          isGrouped(event.inputType) &&
          (editing?.inputType !== event.inputType ||
            node.selectionStart !== editing.end ||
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
      { signal },
    );
    listen(
      node,
      "compositionstart",
      () => {
        entryHistory = snapshot();
        composing = true;
      },
      { signal },
    );
    listen(
      node,
      "compositionend",
      () => {
        composing = false;
        if (entryHistory?.value !== node.value) {
          recordInput("insertCompositionText");
        }
        requestAnimationFrame(() => {
          if (!signal.aborted) {
            requestActivation();
          }
        });
      },
      { signal },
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
