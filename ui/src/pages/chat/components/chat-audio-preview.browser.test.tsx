import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { AssistantAttachments, MessageAttachment } from "./chat-message-attachments-solid.tsx";
import { projectMessageMedia, extractMessageMediaText } from "./chat-message-media-projection.ts";
import type { AssistantAttachmentItem } from "./chat-message-media.ts";
import "../../../styles/base.css";
import "../../../styles/chat/layout.css";
import "../../../styles/chat/message-layout.css";
import "../../../styles/chat/grouped.css";

function audioFixture(): Blob {
  const samples = 16_000;
  const bytes = new ArrayBuffer(44 + samples * 2);
  const data = new DataView(bytes);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) {
      data.setUint8(offset + i, value.charCodeAt(i));
    }
  };
  text(0, "RIFF");
  data.setUint32(4, bytes.byteLength - 8, true);
  text(8, "WAVEfmt ");
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, 8_000, true);
  data.setUint32(28, 16_000, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  text(36, "data");
  data.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    data.setInt16(44 + i * 2, Math.sin(i * 0.23) * Math.sin(i / 610) ** 2 * 24000, true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

afterEach(cleanupSolid);

it.each([390, 1100])("plays unflagged incoming audio inline at %s px", async (width) => {
  await page.viewport(width, 500);
  document.documentElement.dataset.themeMode = "dark";
  const src = URL.createObjectURL(audioFixture());
  const item: AssistantAttachmentItem = {
    type: "attachment",
    attachment: { kind: "audio", label: "Demo recording.wav", mimeType: "audio/wav", url: src },
  };
  try {
    const before = mountSolid(() => (
      <MessageAttachment item={item} options={{}} presentation="card" />
    ));
    await expect.element(page.getByText("Demo recording.wav")).toBeVisible();
    await page.screenshot({ path: `.artifacts/audio-preview/${width}-before.png` });
    before.unmount();
    const view = mountSolid(() => (
      <AssistantAttachments attachments={[item]} options={{}} inlinePlayback={false} />
    ));
    const play = page.getByRole("button", { name: "Play", exact: true });
    await expect.element(play).toBeVisible();
    const media = view.container.querySelector("audio")!;
    await waitForSolid(() => expect(media.duration).toBe(2));
    const card = view.container.querySelector(".chat-assistant-attachment-card")!;
    const bounds = card.getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    await page.screenshot({ path: `.artifacts/audio-preview/${width}-after.png` });
    await userEvent.click(page.getByRole("button", { name: "Mute", exact: true }));
    expect(media.muted).toBe(true);
    await userEvent.click(page.getByRole("button", { name: "Unmute", exact: true }));
    expect(media.muted).toBe(false);
    await userEvent.click(play);
    await waitForSolid(() => expect(media.currentTime).toBeGreaterThan(0), { timeout: 5_000 });
    await userEvent.click(page.getByRole("button", { name: "Pause", exact: true }));
    expect(media.paused).toBe(true);
    const seek = view.container.querySelector<HTMLInputElement>('input[type="range"]')!;
    seek.value = "1";
    seek.dispatchEvent(new Event("input", { bubbles: true }));
    expect(media.currentTime).toBeCloseTo(1, 1);
  } finally {
    cleanupSolid();
    URL.revokeObjectURL(src);
    delete document.documentElement.dataset.themeMode;
  }
});

it("keeps file controls on an upload sent as native audio after history reload", async () => {
  const url = URL.createObjectURL(audioFixture());
  try {
    const file = {
      url,
      fileName: "Chimes.wav",
      contentType: "audio/wav",
      nativeAudio: true,
      audioUpload: true,
      origin: "file",
    };
    const message = { role: "user", content: "", __openclaw: { media: [file] } };
    const { attachments } = projectMessageMedia(message, []);
    const view = mountSolid(() => (
      <AssistantAttachments attachments={attachments} options={{}} inlinePlayback={false} />
    ));
    await expect.element(page.getByText(file.fileName)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Mute", exact: true }));
    expect(view.container.querySelector("audio")?.muted).toBe(true);
    await userEvent.click(page.getByRole("button", { name: "Unmute", exact: true }));
  } finally {
    cleanupSolid();
    URL.revokeObjectURL(url);
  }
});

it.each([390, 1100])(
  "keeps the user clip playable beside its plain-text transcript at %s px",
  async (width) => {
    await page.viewport(width, 500);
    const url = URL.createObjectURL(audioFixture());
    const audioCaption = "Bring the <map> for tomorrow’s hike.";
    const message = {
      role: "user",
      content: "Typed message",
      __openclaw: {
        media: [
          {
            url,
            fileName: "Trail plan.wav",
            contentType: "audio/wav",
            nativeAudio: true,
            audioCaption,
          },
        ],
      },
    };
    try {
      const { attachments } = projectMessageMedia(message, []);
      expect(extractMessageMediaText(message)).toBe("Trail plan.wav");
      const view = mountSolid(() => (
        <div class="chat-group user">
          <AssistantAttachments attachments={attachments} options={{}} inlinePlayback={false} />
        </div>
      ));
      const play = page.getByRole("button", { name: "Play", exact: true });
      await expect.element(play).toBeVisible();
      const media = view.container.querySelector("audio")!;
      await waitForSolid(() => expect(media.duration).toBe(2));
      const bars = view.container.querySelectorAll.bind(view.container);
      await waitForSolid(() =>
        expect(bars(".chat-audio-player__waveform rect").length).toBeGreaterThan(5),
      );
      expect(media.paused).toBe(true);
      expect(view.container.textContent).not.toContain("Trail plan.wav");
      expect(view.container.querySelector(".chat-voice-clip__caption")?.textContent).toBe(
        audioCaption,
      );
      await page.screenshot({ path: `.artifacts/audio-preview/${width}-caption.png` });
      expect(page.getByRole("button", { name: /^(un)?mute$/i }).all()).toHaveLength(0);
      await expect.element(page.getByText(audioCaption)).toBeVisible();
      await userEvent.click(play);
      await waitForSolid(() => expect(media.currentTime).toBeGreaterThan(0));
      await userEvent.click(page.getByRole("button", { name: "Pause", exact: true }));
      expect(media.paused).toBe(true);
      const seek = view.container.querySelector<HTMLInputElement>('input[type="range"]')!;
      seek.value = "1";
      seek.dispatchEvent(new Event("input", { bubbles: true }));
      expect(media.currentTime).toBeCloseTo(1, 1);
    } finally {
      cleanupSolid();
      URL.revokeObjectURL(url);
    }
  },
);
