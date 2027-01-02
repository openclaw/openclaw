import { listen } from "../reactive/listener.ts";
import { hasSkillOutsideWebAddresses, SKILL_REFERENCE_TOKEN } from "./skill-reference-token.ts";
import { readComposerSkillReferences, subscribeSlashCommands } from "./skill-references.ts";

const lowerCase = /[a-z]/u;

export function createNativeSkillProbe(
  node: HTMLTextAreaElement,
  requestActivation: () => void,
  signal: AbortSignal,
) {
  const dispose = subscribeSlashCommands(requestActivation);
  listen(node, "selectionchange", requestActivation, { signal });
  let inspected: string | undefined;
  let literalEnd: number | undefined;
  let insertion: { data: string; start: number; end: number } | undefined;

  function mightHaveReferences() {
    const value = node.value;
    if (value !== inspected) {
      inspected = value;
      insertion = undefined;
      if (value.trimStart().startsWith("/")) {
        literalEnd = undefined;
        return true;
      }
      literalEnd = -1;
      for (const match of value.matchAll(SKILL_REFERENCE_TOKEN)) {
        if (lowerCase.test(match[1]!)) {
          literalEnd = undefined;
          break;
        }
        literalEnd = match.index + match[0].length;
      }
    }
    return literalEnd === undefined;
  }

  return {
    dispose,
    hasReferences(editingValue?: string) {
      return (
        mightHaveReferences() &&
        hasSkillOutsideWebAddresses(
          node.value,
          readComposerSkillReferences(
            node.value,
            editingValue === node.value ? node.selectionStart : undefined,
          ),
        )
      );
    },
    beforeInput(event: InputEvent) {
      const { data } = event;
      const start = node.selectionStart;
      insertion =
        event.isTrusted &&
        !event.isComposing &&
        event.inputType === "insertText" &&
        data &&
        !data.includes("$") &&
        !data.includes("/") &&
        literalEnd !== undefined &&
        start > literalEnd &&
        node.value === inspected
          ? {
              data,
              start,
              end: node.selectionEnd,
            }
          : undefined;
    },
    input(event: InputEvent) {
      const value = node.value;
      if (
        insertion &&
        inspected !== undefined &&
        event.isTrusted &&
        !event.isComposing &&
        event.inputType === "insertText" &&
        event.data === insertion.data &&
        value.length ===
          inspected.length + insertion.start - insertion.end + insertion.data.length &&
        node.selectionStart === insertion.start + insertion.data.length &&
        value.startsWith(inspected.slice(0, insertion.start)) &&
        value.startsWith(insertion.data, insertion.start) &&
        value.endsWith(inspected.slice(insertion.end))
      ) {
        inspected = value;
      }
      insertion = undefined;
    },
  };
}
