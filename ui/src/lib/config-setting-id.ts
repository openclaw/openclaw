/** A setting ID taken from a config path; only {@link configSettingId} makes one. */
export type ConfigSettingPath = string & { readonly configSettingPath: true };

/**
 * ID of one schema setting: its config path, such as `gateway.publicOrigin`. It is the row's
 * element ID and the anchor a settings link names. A section root is addressed by its
 * `config-section-*` ID, and list items share their list's path, so neither has one.
 */
export function configSettingId(path: Array<string | number>): ConfigSettingPath | undefined {
  if (path.length < 2 || path.some((segment) => typeof segment !== "string")) {
    return undefined;
  }
  const server = path[2];
  // Keep ordinary bookmarks, including numeric record keys. Literal dots in
  // an MCP server name would collide with a field of another server.
  const id =
    path[0] === "mcp" && path[1] === "servers" && typeof server === "string" && server.includes(".")
      ? [`mcp.servers[${JSON.stringify(server)}]`, ...path.slice(3)].join(".")
      : path.join(".");
  // SAFETY: these string segments form one concrete config path.
  return id as ConfigSettingPath;
}

/** Whether a Setting link names this config row or a field inside it. */
export function isConfigSettingWithin(id: string, root: ConfigSettingPath | undefined): boolean {
  return Boolean(root && (id === root || id.startsWith(`${root}.`) || id.startsWith(`${root}[`)));
}

/** ID of the element that names a setting row; a marked row is labelled by it. */
export function configSettingTitleId(path: Array<string | number>): string | undefined {
  const id = configSettingId(path);
  return id && `${id}-title`;
}

/** Config section a setting ID belongs to; null for anchors that are not setting IDs. */
export function configSettingSection(settingId: string | null): string | null {
  const separator = settingId?.search(/[.[]/u) ?? -1;
  return settingId && separator > 0 ? settingId.slice(0, separator) : null;
}
