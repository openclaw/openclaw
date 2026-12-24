export type ConfigSettingPath = string & { readonly configSettingPath: true };

export function configSettingId(path: Array<string | number>): ConfigSettingPath | undefined {
  if (path.length < 2 || path.some((segment) => typeof segment !== "string")) {
    return undefined;
  }
  const server = path[2];
  const id =
    path[0] === "mcp" && path[1] === "servers" && typeof server === "string" && server.includes(".")
      ? [`mcp.servers[${JSON.stringify(server)}]`, ...path.slice(3)].join(".")
      : path.join(".");
  // SAFETY: these string segments form one concrete config path.
  return id as ConfigSettingPath;
}

export function isConfigSettingWithin(id: string, root: ConfigSettingPath | undefined): boolean {
  return Boolean(root && (id === root || id.startsWith(`${root}.`) || id.startsWith(`${root}[`)));
}

export function configSettingTitleId(path: Array<string | number>): string | undefined {
  const id = configSettingId(path);
  return id && `${id}-title`;
}

export function configSettingSection(settingId: string | null): string | null {
  const separator = settingId?.search(/[.[]/u) ?? -1;
  return settingId && separator > 0 ? settingId.slice(0, separator) : null;
}
