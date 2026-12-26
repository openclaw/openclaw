export type SearchTarget = Text | HTMLElement;
export type BlockText = {
  text: string;
  nodes: SearchTarget[];
  starts: number[];
  ends: number[];
  hasMathLabel: boolean;
};
export type HighlightViewport = Pick<DOMRect, "top" | "right" | "bottom" | "left">;
type Match = { from: number; to: number; range?: Range };
export type NodeMatches = { node: SearchTarget; matches: Match[]; clip: Element | null };
export type HighlightBlockMatches = { content: BlockText; nodes: NodeMatches[] };

export type HighlightPaneMatcher = {
  matchBlock(element: HTMLElement, previous?: HighlightBlockMatches): HighlightBlockMatches;
  visibleBounds(
    node: SearchTarget,
    probe: Range,
    viewport: HighlightViewport,
  ): [number, number] | null;
};
