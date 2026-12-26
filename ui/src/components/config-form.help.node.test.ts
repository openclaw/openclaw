import { describe, expect, it } from "vitest";
import { summarizeConfigHelp } from "./config-form.help.ts";

describe("summarizeConfigHelp", () => {
  it("keeps short help whole with nothing on demand", () => {
    expect(summarizeConfigHelp("Network bind profile")).toEqual({
      summary: "Network bind profile",
      clipped: false,
    });
  });

  it("shows the first sentence and leaves the rest on demand", () => {
    expect(
      summarizeConfigHelp("Queue mode for active runs. Use steer to inject prompts into the run."),
    ).toEqual({ summary: "Queue mode for active runs.", clipped: true });
  });

  it("stops before a list of values", () => {
    expect(
      summarizeConfigHelp('Controls provider catalog behavior: "merge" keeps built-ins.').summary,
    ).toBe("Controls provider catalog behavior");
  });

  it("does not stop at abbreviations, quoted text or parentheses", () => {
    expect(
      summarizeConfigHelp('Targeted logs by flag (e.g. "a.b. c") and more. Second sentence.')
        .summary,
    ).toBe('Targeted logs by flag (e.g. "a.b. c") and more.');
  });

  it("moves a default note out of the sentence", () => {
    expect(summarizeConfigHelp("Fetch updates in the background (default: true).")).toEqual({
      summary: "Fetch updates in the background.",
      clipped: true,
    });
  });

  it("offers the full text when one sentence may not fit its line", () => {
    const sentence = `${"word ".repeat(12).trim()}.`;
    expect(summarizeConfigHelp(sentence, "beside").clipped).toBe(true);
    expect(summarizeConfigHelp(sentence, "full").clipped).toBe(false);
  });

  it("drops a sentence that only restates the label", () => {
    expect(summarizeConfigHelp("Primary model.", "beside", "Primary model")).toEqual({
      summary: "",
      clipped: false,
    });
  });

  it("keeps what a restated label leaves out on demand", () => {
    expect(
      summarizeConfigHelp("Primary model (provider/model).", "beside", "Primary model"),
    ).toEqual({ summary: "", clipped: true });
    expect(summarizeConfigHelp("Primary model. Used first.", "beside", "Primary model")).toEqual({
      summary: "",
      clipped: true,
    });
  });

  it("keeps a sentence that says more than the label", () => {
    expect(
      summarizeConfigHelp("Ordered fallback models (provider/model).", "beside", "Fallbacks")
        .summary,
    ).toBe("Ordered fallback models (provider/model).");
  });

  it("treats missing help as empty", () => {
    expect(summarizeConfigHelp(undefined)).toEqual({ summary: "", clipped: false });
  });

  it("ends a Chinese sentence at its full-width stop", () => {
    expect(
      summarizeConfigHelp(
        "缓存跟踪日志设置，用于观察嵌入式运行中的缓存决策和载荷上下文。请仅在调试时临时启用，并在调试结束后禁用，以减少日志中留存的敏感信息。",
      ),
    ).toEqual({
      summary: "缓存跟踪日志设置，用于观察嵌入式运行中的缓存决策和载荷上下文。",
      clipped: true,
    });
  });

  it("keeps a short Chinese sentence whole", () => {
    expect(summarizeConfigHelp("网络绑定配置。")).toEqual({
      summary: "网络绑定配置。",
      clipped: false,
    });
  });

  it("offers the full text when a Chinese line has no stop and overflows", () => {
    const sentence =
      "这是一段没有任何句末标点但字数很多的中文说明文本用来验证按显示宽度估算是否会在单行内溢出";
    expect(sentence).not.toMatch(/[。！？；：]/);
    expect(sentence.length).toBeLessThanOrEqual(80);
    expect(summarizeConfigHelp(sentence, "full")).toEqual({ summary: sentence, clipped: true });
  });

  it("stops a Chinese clause at a full-width semicolon or colon", () => {
    expect(
      summarizeConfigHelp("这是用于测试的足够长的中文帮助文本；后面的内容应当被隐藏。"),
    ).toEqual({
      summary: "这是用于测试的足够长的中文帮助文本",
      clipped: true,
    });
    expect(
      summarizeConfigHelp("这是用于测试的足够长的中文帮助文本：后面的内容应当被隐藏。"),
    ).toEqual({
      summary: "这是用于测试的足够长的中文帮助文本",
      clipped: true,
    });
  });

  it("does not stop a Chinese clause before a full-width semicolon past the threshold", () => {
    expect(summarizeConfigHelp("简短说明；后面还有内容。")).toEqual({
      summary: "简短说明；后面还有内容。",
      clipped: false,
    });
  });

  it("keeps a full-width colon inside full-width parentheses inside the sentence", () => {
    expect(summarizeConfigHelp("记录嵌入式智能体运行的缓存跟踪快照（默认值：false）。")).toEqual({
      summary: "记录嵌入式智能体运行的缓存跟踪快照（默认值：false）。",
      clipped: false,
    });
  });

  it("keeps a full-width semicolon inside full-width parentheses inside the sentence", () => {
    expect(
      summarizeConfigHelp("记录嵌入式智能体运行的缓存跟踪快照（默认值：false；仅调试）。"),
    ).toEqual({
      summary: "记录嵌入式智能体运行的缓存跟踪快照（默认值：false；仅调试）。",
      clipped: false,
    });
  });

  it("still stops a Chinese clause outside full-width parentheses", () => {
    expect(
      summarizeConfigHelp(
        "缓存跟踪日志设置，用于观察嵌入式运行中的缓存决策和载荷上下文（默认值：false）。请仅在调试时临时启用，并在调试结束后禁用。",
      ),
    ).toEqual({
      summary: "缓存跟踪日志设置，用于观察嵌入式运行中的缓存决策和载荷上下文（默认值：false）。",
      clipped: true,
    });
  });
});
