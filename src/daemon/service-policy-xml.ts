import { DOMParser } from "linkedom";

/** Required policy must still exist. Optional plist fields also preserve absence. */
export function preserveServicePolicyXml(
  destinationXml: string,
  sourceXml: string,
  keys: readonly string[],
  format: "plist" | "Task",
  optionalPlistKeys?: ReadonlySet<string>,
): string {
  const parser = new DOMParser();
  const candidate = parser.parseFromString(destinationXml, "text/xml");
  const installed = parser.parseFromString(sourceXml, "text/xml");
  const field = (document: typeof candidate, key: string) =>
    format === "plist"
      ? [...document.querySelectorAll("plist > dict > key")].find(
          (node) => node.textContent === key,
        )?.nextElementSibling
      : document.querySelector(key.replaceAll(".", " > "));
  const required = new Set(keys);
  const dict = optionalPlistKeys && candidate.querySelector("plist > dict");
  for (const key of new Set([...keys, ...(optionalPlistKeys ?? [])])) {
    const original = field(installed, key);
    const replacement = field(candidate, key);
    if (dict && optionalPlistKeys?.has(key)) {
      if (!original && !required.has(key)) {
        replacement?.previousElementSibling?.remove();
        replacement?.remove();
        continue;
      }
      if (original && !replacement) {
        dict.append(original.previousElementSibling!.cloneNode(true), original.cloneNode(true));
        continue;
      }
    }
    if (!original || !replacement) {
      throw new Error(`Custom service policy ${key} disappeared before publication.`);
    }
    replacement.replaceWith(original.cloneNode(true));
  }
  return `${destinationXml.slice(0, destinationXml.indexOf(`<${format}`))}${candidate.documentElement.outerHTML}\n`;
}

/** Change the parked job's launch command while retaining its native policy, including custom triggers. */
export function rebindLaunchAgentCommandXml(previous: string, generated: string): string {
  return preserveServicePolicyXml(
    previous,
    generated,
    ["Label", "ProgramArguments"],
    "plist",
    new Set(["Label", "Program", "ProgramArguments", "WorkingDirectory", "EnvironmentVariables"]),
  );
}
