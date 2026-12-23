import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function readAcpSelectOption(
  configOptions: unknown,
  category: "model" | "thought_level" | "mode",
) {
  if (!Array.isArray(configOptions)) {
    return undefined;
  }
  const option = configOptions.filter(isRecord).find((entry) => entry.category === category);
  if (
    option?.type !== "select" ||
    typeof option.id !== "string" ||
    !option.id ||
    typeof option.currentValue !== "string" ||
    !Array.isArray(option.options)
  ) {
    return undefined;
  }
  const values = option.options.flatMap((item: unknown) => {
    if (!isRecord(item)) {
      return [];
    }
    const choices: unknown[] = Array.isArray(item.options) ? item.options : [item];
    return choices.flatMap((choice) =>
      isRecord(choice) && typeof choice.value === "string" ? [choice.value] : [],
    );
  });
  return { id: option.id, currentValue: option.currentValue, values };
}
