import { Show, createContext, onSettled, useContext } from "solid-js";

export type ProcessDetailsReturn = {
  instanceId: string;
  focus: (target: HTMLButtonElement) => void;
};

export const ProcessDetailsReturnFocus = createContext<
  (() => ProcessDetailsReturn | undefined) | null
>(null);

export function RestoreProcessDetailsFocus(props: {
  presented: boolean;
  instanceId: string;
  button: () => HTMLButtonElement | undefined;
}) {
  const pending = useContext(ProcessDetailsReturnFocus);
  const matching = () => {
    const request = pending?.();
    return props.presented && request?.instanceId === props.instanceId ? request : undefined;
  };
  return (
    pending && (
      <Show when={matching()} keyed>
        {(request) => {
          onSettled(() => {
            const button = props.button();
            if (button) {
              request.focus(button);
            }
          });
          return null;
        }}
      </Show>
    )
  );
}
