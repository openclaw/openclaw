import { activateOPButton } from "@1password/save-button";
import { encodeOnePasswordKit } from "./onepassword-payload.js";

export function mountOnePasswordKit(
  host: HTMLElement,
  payload: { title: string; username: string; code: string; notes: string; url: string },
  onEnabled: (enabled: boolean) => void,
): () => void {
  const element = document.createElement("onepassword-save-button");
  const value = encodeOnePasswordKit(payload);
  element.setAttribute("data-onepassword-type", "login");
  if (!value) {
    throw new Error("1Password kit encoding failed");
  }
  element.setAttribute("value", value);
  element.setAttribute("padding", "none");
  element.setAttribute("lang", document.documentElement.lang || "en");
  element.setAttribute("data-theme", document.documentElement.dataset.themeMode || "light");
  host.append(element);

  const observer = new MutationObserver((records) => {
    for (const { target } of records) {
      if (
        target instanceof HTMLButtonElement &&
        target.hasAttribute("data-onepassword-save-button")
      ) {
        onEnabled(!target.disabled);
      }
    }
  });
  if (element.shadowRoot) {
    observer.observe(element.shadowRoot, {
      attributes: true,
      attributeFilter: ["disabled"],
      subtree: true,
    });
  }
  activateOPButton();
  onEnabled(false);

  return () => {
    observer.disconnect();
    element.removeAttribute("value");
    const root = element.shadowRoot;
    if (root) {
      const nodes = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
        if (node instanceof HTMLButtonElement) {
          node.value = "";
          node.removeAttribute("value");
          node.disabled = true;
        }
      }
    }
    element.remove();
  };
}
