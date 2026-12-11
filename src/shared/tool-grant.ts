export type ExactToolGrant<Names extends readonly string[] = string[]> = {
  readonly mode: "exact";
  readonly allow: Names;
};

export type ToolGrant<Names extends readonly string[] = string[]> = Names | ExactToolGrant<Names>;

export function isExactToolGrant<Names extends readonly string[]>(
  grant: ToolGrant<Names> | undefined,
): grant is ExactToolGrant<Names> {
  return grant !== undefined && !Array.isArray(grant);
}

export function toolGrantNames<Names extends readonly string[]>(grant: ToolGrant<Names>): Names;
export function toolGrantNames<Names extends readonly string[]>(
  grant: ToolGrant<Names> | undefined,
): Names | undefined;
export function toolGrantNames<Names extends readonly string[]>(
  grant: ToolGrant<Names> | undefined,
): Names | undefined {
  return isExactToolGrant(grant) ? grant.allow : grant;
}

export function exactToolGrant(names: string[]): ExactToolGrant {
  return { mode: "exact", allow: names };
}

export function toolGrantPolicy(grant?: ToolGrant) {
  return grant === undefined ? undefined : isExactToolGrant(grant) ? grant : { allow: grant };
}

export type ToolGrantOptions = { toolsAllow?: string[]; exactToolGrant?: ExactToolGrant };

export function readToolGrant(options?: {
  toolsAllow?: ToolGrant;
  exactToolGrant?: ExactToolGrant;
}): ToolGrant | undefined {
  return options?.exactToolGrant ?? options?.toolsAllow;
}

export function projectToolGrant(grant?: ToolGrant) {
  return isExactToolGrant(grant)
    ? { toolsAllow: [], exactToolGrant: grant }
    : { toolsAllow: grant, exactToolGrant: undefined };
}
