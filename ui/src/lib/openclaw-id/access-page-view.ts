export type RequestView = "shown" | "hidden" | "loading";

export type AccessPageView = {
  back: () => void;
  requestView: (search: string) => RequestView;
};

let current: AccessPageView | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export const accessPageView = {
  back: () => current?.back(),
  requestView: (search: string): RequestView => current?.requestView(search) ?? "hidden",
  changed: notify,
  publish(view: AccessPageView): () => void {
    current = view;
    notify();
    return () => {
      if (current === view) {
        current = undefined;
        notify();
      }
    };
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
