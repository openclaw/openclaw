import { createContext, type Accessor } from "solid-js";

export const ContentPresentation = createContext<Accessor<boolean>>(() => true);
