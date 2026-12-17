import { createContext } from "solid-js";

export const TranscriptMedia = createContext<{
  disconnect: Set<() => void>;
  prepareThumbnail?: (image: HTMLImageElement) => void;
} | null>(null);
