import fs from "node:fs";

const STEP_FILE = process.env.ANCHOR_TEST_STEP_FILE;
const OFFSET = Number(process.env.ANCHOR_TEST_OFFSET || 0);
const realNow = Date.now.bind(Date);
let stepped = false;
Date.now = function () {
  if (!stepped && STEP_FILE && fs.existsSync(STEP_FILE)) {
    stepped = true;
    process.stderr.write(`[anchor-clock-step] wall-clock STEP armed: +${OFFSET}ms\n`);
  }
  return stepped ? realNow() + OFFSET : realNow();
};
process.stderr.write(`[anchor-clock-step] preload loaded offset=${OFFSET}\n`);
