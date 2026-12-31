export type RequestView = "shown" | "hidden" | "loading";

export type AccessPageView = {
  requestView: (search: string) => RequestView;
};

let current: AccessPageView | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export const accessPageView = {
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
