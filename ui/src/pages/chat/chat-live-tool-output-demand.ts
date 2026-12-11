type OutputDemandHost = {
  sessionKey?: string;
  settings?: { chatInlineCommands?: boolean };
  inlineCommandPresentation?: unknown;
};

const groupedDemand = new WeakMap<OutputDemandHost, { key: string; cards: Set<string> }>();

export function setGroupedToolOutputExpanded(
  host: OutputDemandHost,
  key: string,
  card: string,
  expanded: boolean,
): void {
  if (key !== host.sessionKey) {
    return;
  }
  let demand = groupedDemand.get(host);
  if (demand?.key !== key) {
    demand = { key, cards: new Set() };
    groupedDemand.set(host, demand);
  }
  if (expanded) {
    demand.cards.add(card);
  } else {
    demand.cards.delete(card);
  }
}

export function requestsLiveToolOutput(host: OutputDemandHost): boolean {
  const demand = groupedDemand.get(host);
  return (
    (host.settings?.chatInlineCommands === true && host.inlineCommandPresentation !== undefined) ||
    (demand !== undefined && demand.key === host.sessionKey && demand.cards.size > 0)
  );
}
