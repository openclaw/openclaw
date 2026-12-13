import { createContext } from "solid-js";

export const TranscriptMediaDisconnect = createContext<Set<() => void> | null>(null);
