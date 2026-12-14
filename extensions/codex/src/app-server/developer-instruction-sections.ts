export function joinPresentSections(...sections: Array<string | undefined>): string {
  return sections.filter((section): section is string => Boolean(section?.trim())).join("\n\n");
}

export function renderCodexThreadPolicy(...sections: Array<string | undefined>): string {
  return `<thread_policy>\n${joinPresentSections(...sections)}\n</thread_policy>`;
}
