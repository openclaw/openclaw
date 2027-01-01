import { expect, it } from "vitest";
import {
  appendRecreatedNotice,
  oweRecreatedNotice,
  readOwedRecreatedNotice,
  settleRecreatedNotice,
} from "./recreated-notice.js";

const other = "agent:main:other";

it("keeps the notice owed until a request that carries it is sent", () => {
  const sessionKey = "agent:main:sent";
  oweRecreatedNotice(sessionKey, "tree");
  oweRecreatedNotice(other, "other-tree");
  expect(readOwedRecreatedNotice(sessionKey, "replacement")).toBeUndefined();
  const notice = readOwedRecreatedNotice(sessionKey, "tree");
  settleRecreatedNotice(sessionKey, { prompt: "compaction" });
  expect(readOwedRecreatedNotice(sessionKey, "tree")).toBe(notice);
  const runtimeContextFragments = appendRecreatedNotice({}, notice);
  expect(runtimeContextFragments).toHaveLength(1);
  expect(appendRecreatedNotice({ runtimeContextFragments }, notice)).toHaveLength(1);
  settleRecreatedNotice(sessionKey, { runtimeContextFragments });
  expect(readOwedRecreatedNotice(sessionKey, "tree")).toBeUndefined();
  expect(readOwedRecreatedNotice(other, "other-tree")).toBe(notice);
});
