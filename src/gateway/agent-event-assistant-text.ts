import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";

type AssistantTextInput = {
  text?: string;
  delta?: string;
  itemId?: string;
  occurrenceId?: string;
  replace?: boolean;
  replaceable?: boolean;
  managedMediaUrls?: string[];
};

export type AssistantTextSnapshot = {
  text: string;
  scope?: {
    itemId: string;
    prefix: string;
    boundaryNewlines: number;
    separatorLength: number;
  };
};

export function resolveAssistantResultText(result: unknown): string | undefined {
  const payloads = asOptionalObjectRecord(result)?.payloads;
  const texts = Array.isArray(payloads)
    ? payloads.flatMap((payload) => {
        const text = asOptionalObjectRecord(payload)?.text;
        return typeof text === "string" ? [text] : [];
      })
    : [];
  return texts.length > 0 ? texts.filter(Boolean).join("\n\n") : undefined;
}

export function createAssistantTextStream(holdOutput: boolean) {
  let current: AssistantTextSnapshot = { text: "" };
  let streamed = current;
  let pending: AssistantTextSnapshot | undefined;
  return {
    get streamedText() {
      return streamed.text;
    },
    update(
      data: unknown,
      rawDelta?: string,
    ): { delta?: string; replacement?: "representable" | "unrepresentable" } {
      let input = resolveAssistantTextInput(data);
      if (!input) {
        return {};
      }
      if (rawDelta !== undefined) {
        input = { ...input, text: undefined, delta: rawDelta };
      }
      if (input.replaceable || pending) {
        pending = mergeAssistantText(
          pending ?? current,
          !input.itemId && input.text !== undefined ? { ...input, replace: true } : input,
          "append-only",
        );
        return !input.replaceable &&
          input.replace &&
          input.text !== undefined &&
          pending.text.startsWith(streamed.text)
          ? { replacement: "representable" }
          : {};
      }
      const previous = current;
      const merged = mergeAssistantText(previous, input, "append-only");
      current = merged;
      if (holdOutput) {
        return {};
      }
      const delta =
        previous === streamed && merged.appendedText !== undefined
          ? merged.appendedText
          : merged.text.startsWith(streamed.text)
            ? merged.text.slice(streamed.text.length)
            : undefined;
      if (delta === undefined) {
        return { replacement: "unrepresentable" };
      }
      streamed = current;
      return {
        delta,
        ...(input.replace && input.text !== undefined
          ? { replacement: "representable" as const }
          : {}),
      };
    },
    complete(resultText: string | undefined, fallbackText: string): string {
      if (pending) {
        return resultText ?? (pending.text || (streamed.text ? "" : fallbackText));
      }
      return streamed.text ? current.text : (resultText ?? current.text) || fallbackText;
    },
  };
}

export function resolveAssistantTextInput(
  data: unknown,
  managedMediaUrls?: unknown,
): AssistantTextInput | undefined {
  const record = asOptionalObjectRecord(data);
  if (!record || (typeof record.text !== "string" && typeof record.delta !== "string")) {
    return undefined;
  }
  const urls = managedMediaUrls ?? record.managedMediaUrls;
  return {
    text: typeof record.text === "string" ? record.text : undefined,
    delta: typeof record.delta === "string" ? record.delta : undefined,
    itemId: typeof record.itemId === "string" && record.itemId ? record.itemId : undefined,
    occurrenceId:
      typeof record.occurrenceId === "string" && record.occurrenceId
        ? record.occurrenceId
        : undefined,
    replace: record.replace === true,
    replaceable: record.replaceable === true,
    managedMediaUrls: Array.isArray(urls)
      ? urls.filter((url): url is string => typeof url === "string")
      : undefined,
  };
}

export function mergeAssistantText(
  previous: AssistantTextSnapshot,
  input: AssistantTextInput,
  unkeyed: "live" | "append-only",
  itemId = input.itemId,
): AssistantTextSnapshot & {
  appendedText?: string;
} {
  let scope = previous.scope;
  if (!itemId) {
    scope = undefined;
  } else if (scope?.itemId !== itemId) {
    const prefix = input.replace && input.replaceable ? "" : previous.text;
    scope = {
      itemId,
      prefix,
      boundaryNewlines: !prefix || prefix.endsWith("\n\n") ? 0 : prefix.endsWith("\n") ? 1 : 2,
      separatorLength: 0,
    };
  }
  let text: string;
  if (scope) {
    if (
      input.text === undefined &&
      scope === previous.scope &&
      previous.text.length - scope.prefix.length - scope.separatorLength >= 2
    ) {
      const appendedText = input.delta ?? "";
      return { text: previous.text + appendedText, scope, appendedText };
    }
    const itemText =
      input.text ??
      (scope === previous.scope
        ? previous.text.slice(scope.prefix.length + scope.separatorLength)
        : "") + (input.delta ?? "");
    const leadingNewlines = itemText.startsWith("\n\n") ? 2 : itemText.startsWith("\n") ? 1 : 0;
    if (!scope.prefix) {
      scope.boundaryNewlines = Math.min(
        scope.boundaryNewlines,
        scope.separatorLength + leadingNewlines,
      );
    }
    scope.separatorLength = itemText ? Math.max(0, scope.boundaryNewlines - leadingNewlines) : 0;
    text = scope.prefix + "\n".repeat(scope.separatorLength) + itemText;
  } else if (input.text === undefined) {
    const appendedText = input.delta ?? "";
    return { text: previous.text + appendedText, scope, appendedText };
  } else if (unkeyed === "append-only") {
    if (input.replace) {
      return { text: input.text, scope };
    }
    if (input.text.startsWith(previous.text)) {
      return { text: input.text, scope, appendedText: input.text.slice(previous.text.length) };
    }
    const appendedText = input.delta ?? input.text;
    return { text: previous.text + appendedText, scope, appendedText };
  } else if (
    previous.text &&
    input.text.length > previous.text.length &&
    input.text.startsWith(previous.text)
  ) {
    text = input.text;
  } else if (input.delta) {
    text = previous.text + input.delta;
  } else {
    text = previous.text.startsWith(input.text) ? previous.text : input.text;
  }
  return { text, scope };
}
