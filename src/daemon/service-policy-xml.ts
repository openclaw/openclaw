import { DOMParser } from "linkedom";

/** Preserve audited native policy nodes without decoding plist data/date values as JSON. */
export function preserveServicePolicyXml(
  generated: string,
  previous: string,
  keys: readonly string[],
  format: "plist" | "Task",
): string {
  const parser = new DOMParser();
  const candidate = parser.parseFromString(generated, "text/xml");
  const installed = parser.parseFromString(previous, "text/xml");
  const field = (document: typeof candidate, key: string) =>
    format === "plist"
      ? [...document.querySelectorAll("plist > dict > key")].find(
          (node) => node.textContent === key,
        )?.nextElementSibling
      : document.querySelector(key.replaceAll(".", " > "));
  for (const key of keys) {
    const original = field(installed, key);
    const replacement = field(candidate, key);
    if (!original || !replacement) {
      throw new Error(`Custom service policy ${key} disappeared before publication.`);
    }
    replacement.replaceWith(original.cloneNode(true));
  }
  return `${generated.slice(0, generated.indexOf(`<${format}`))}${candidate.documentElement.outerHTML}\n`;
}

/** Change the parked job's launch command while retaining its native policy, including custom triggers. */
export function rebindLaunchAgentCommandXml(previous: string, generated: string): string {
  const parser = new DOMParser();
  const saved = parser.parseFromString(previous, "text/xml");
  const updated = parser.parseFromString(generated, "text/xml");
  const commandKeys = new Set([
    "Label",
    "Program",
    "ProgramArguments",
    "WorkingDirectory",
    "EnvironmentVariables",
  ]);
  const commandNodes = (document: typeof saved) =>
    [...document.querySelectorAll("plist > dict > key")].flatMap((key) =>
      commandKeys.has(key.textContent ?? "") ? [key, key.nextElementSibling!] : [],
    );
  const dict = saved.querySelector("plist > dict");
  if (!dict) {
    throw new Error("Cannot rebind a LaunchAgent without a saved definition.");
  }
  for (const node of commandNodes(saved)) {
    node.remove();
  }
  dict.append(...commandNodes(updated));
  return `${previous.slice(0, previous.indexOf("<plist"))}${saved.documentElement.outerHTML}\n`;
}
