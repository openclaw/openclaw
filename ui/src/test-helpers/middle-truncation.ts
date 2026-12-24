export function readMiddleTruncation(element: Element) {
  const style = getComputedStyle(element);
  const ending = style.getPropertyValue("hyphenate-character").slice(1, -1);
  const context = document.createElement("canvas").getContext("2d")!;
  context.font = style.font;
  return {
    text: element.textContent,
    title: element.getAttribute("title"),
    clipped: element.scrollHeight > element.clientHeight + 2,
    oneLine: element.clientHeight <= Math.ceil(Number.parseFloat(style.lineHeight)) + 1,
    ending,
    endingFits: context.measureText(ending).width < element.clientWidth,
  };
}
