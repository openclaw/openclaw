import { afterEach, expect, it, vi } from "vitest";
import { openSameOriginWindow } from "./same-origin-window.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it("keeps the opener for a page on this origin and refuses other origins", () => {
  const popup = document.createElement("iframe");
  document.body.append(popup);
  const opened = popup.contentWindow!;
  const openMock = vi.spyOn(window, "open").mockReturnValue(opened);

  expect(openSameOriginWindow("/_loader/v2.html?member-kit")).toBe(opened);
  expect(openMock).toHaveBeenCalledWith(
    new URL("/_loader/v2.html?member-kit", window.location.href).href,
    "_blank",
  );
  expect(openSameOriginWindow("https://other.example/_loader/v2.html")).toBeNull();
  expect(openSameOriginWindow("javascript:alert(1)")).toBeNull();
  expect(openMock).toHaveBeenCalledOnce();
  popup.remove();
});
