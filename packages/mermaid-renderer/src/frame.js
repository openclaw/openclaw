(() => {
  const pele = globalThis.pele;
  const truncateUtf16Safe = (value, maxLength) => {
    if (value.length <= maxLength) {
      return value;
    }
    const boundary =
      /[\uD800-\uDBFF]/u.test(value[maxLength - 1]) && /[\uDC00-\uDFFF]/u.test(value[maxLength])
        ? maxLength - 1
        : maxLength;
    return value.slice(0, boundary);
  };
  const limitError = (message) => Object.assign(new Error(message), { code: "limit" });
  const offlineCsp = document.createElement("meta");
  offlineCsp.httpEquiv = "Content-Security-Policy";
  offlineCsp.content =
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  document.head.append(offlineCsp);

  const initialize = (event) => {
    if (
      event.source !== parent ||
      event.data?.type !== "openclaw:mermaid-init" ||
      !event.ports[0]
    ) {
      return;
    }
    window.removeEventListener("message", initialize);
    const port = event.ports[0];
    const properties = event.data.presentationAttributes;
    let busy = false;
    const render = ({
      data: { id, source, theme, maxSourceLength, maxEdges, maxSvgLength, maxSvgElements },
    }) => {
      if (busy) {
        return;
      }
      busy = true;
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      try {
        const { svg } = pele.render(source, {
          idPrefix: `diagram-${id}`,
          fontFamily: theme.fontFamily,
          fontSize: 14,
          limit: maxSourceLength,
          maxEdges,
          outputLimit: maxSvgLength,
          links: false,
          images: false,
        });
        if (svg.length > maxSvgLength) {
          throw limitError("Mermaid diagram output is too large.");
        }
        container.innerHTML = svg;
        const root = container.querySelector("svg");
        if (!root) {
          throw new Error("Mermaid returned an invalid diagram.");
        }
        for (const [property, value] of Object.entries({
          bg: theme.background,
          fg: theme.foreground,
          muted: theme.muted,
          line: theme.muted,
          surface: theme.background,
          "surface-alt": theme.background,
          border: theme.border,
          accent: theme.accent,
          font: theme.fontFamily,
        })) {
          root.style.setProperty(`--pele-${property}`, value);
        }
        const elements = [root, ...root.querySelectorAll("*")];
        if (elements.length > maxSvgElements) {
          throw limitError("Mermaid diagram contains too many elements.");
        }
        const styles = elements.map((element) => {
          const computed = getComputedStyle(element);
          return properties.map((property) => [property, computed.getPropertyValue(property)]);
        });
        elements.forEach((element, index) => {
          for (const [property, value] of styles[index]) {
            if (value) {
              element.setAttribute(property, value);
            }
          }
          element.removeAttribute("style");
        });
        root.querySelectorAll("style").forEach((style) => style.remove());
        const result = new XMLSerializer().serializeToString(root);
        if (result.length > maxSvgLength) {
          throw limitError("Mermaid diagram output is too large.");
        }
        port.postMessage({ id, svg: result });
      } catch (error) {
        port.postMessage({
          id,
          error: truncateUtf16Safe(String(error instanceof Error ? error.message : error), 1_000),
          tooLarge: error?.code === "limit",
        });
      } finally {
        document.body.replaceChildren();
        busy = false;
      }
    };
    port.addEventListener("message", render);
    port.start();
    port.postMessage({ type: "ready" });
  };
  window.addEventListener("message", initialize);
})();
