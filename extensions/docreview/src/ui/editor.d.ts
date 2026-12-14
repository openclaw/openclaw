import type { createReviewClient } from "../../browser/client.js";

export function mountReviewEditor(
  root: ShadowRoot | HTMLElement,
  options: {
    client: ReturnType<typeof createReviewClient>;
    signal: AbortSignal;
    href: (documentId: string) => string;
    navigate: (documentId: string) => void;
    canWrite: boolean;
  },
): {
  select: (documentId?: string) => void;
  setWritable: (value: boolean) => void;
  dispose: () => void;
};
