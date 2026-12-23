function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildNodeJoinCommands(input: {
  joinLink: string;
  discoveryUrl: string | null;
  version: string;
  displayName?: string;
}): { command: string; installedCommand: string } | null {
  if (input.discoveryUrl === null) {
    return null;
  }
  const displayName = input.displayName ? ` --display-name ${quote(input.displayName)}` : "";
  const suffix = `node join ${quote(input.joinLink)} --discovery-url ${quote(input.discoveryUrl)}${displayName} --service`;
  return {
    command: `npx -y ${quote(`openclaw@${input.version}`)} ${suffix}`,
    installedCommand: `openclaw ${suffix}`,
  };
}
