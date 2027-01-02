import { createContext } from "solid-js";

export const TranscriptReadPresentation = createContext<() => boolean>(() => false);
