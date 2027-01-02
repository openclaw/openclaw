import fixture from "./standing-approval-upgrade-kinds.fixture.json" with { type: "json" };

type StableKind = keyof typeof fixture.rows;
type StableRow = { snapshot?: object | null; job?: object; config: string; definition: string };

function rebuildRow({ snapshot, job, config, definition }: StableRow) {
  const { operatorSource, ...base } = fixture.base;
  const { source } = operatorSource;
  const login = {
    ...operatorSource,
    source: { ...source, snapshot: { ...source.snapshot, ...snapshot } },
  };
  return {
    job: { ...base, ...(snapshot === null ? {} : { operatorSource: login }), ...job },
    config,
    definition,
  };
}

export const stableKindRows = Object.fromEntries(
  Object.entries<StableRow>(fixture.rows).map(([kind, row]) => [kind, rebuildRow(row)]),
) as Record<StableKind, ReturnType<typeof rebuildRow>>;
