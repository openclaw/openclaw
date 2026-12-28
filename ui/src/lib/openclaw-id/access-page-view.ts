export type AccessPageView = {
  back: () => void;
  showsRequest: (search: string) => boolean;
};

let current: AccessPageView | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export const accessPageView = {
  back: () => current?.back(),
  showsRequest: (search: string) => current?.showsRequest(search) === true,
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
