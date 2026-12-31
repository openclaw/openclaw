import { expect, it } from "vitest";
import { createSetupMotion } from "./setup-motion.ts";

it("finishes resizing without jumping when the dialog opens at a scale", async ({
  onTestFinished,
}) => {
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.style.scale = "0.8";
  const body = dialog.appendChild(document.createElement("div"));
  const motion = createSetupMotion();
  motion.body(body);
  const stop = motion.observe();
  onTestFinished(() => {
    stop();
    dialog.remove();
  });

  const content = document.createElement("div");
  content.style.height = "200px";
  body.append(content);
  await Promise.resolve();
  dialog.style.scale = "none";
  const [animation] = body.getAnimations();
  if (!animation?.effect) {
    throw new Error("Expected the body height animation to be active");
  }
  animation.pause();
  animation.currentTime = Number(animation.effect.getComputedTiming().endTime) - 1;
  const beforeFinish = body.offsetHeight;
  animation.finish();
  expect(body.offsetHeight).toBe(beforeFinish);
});
