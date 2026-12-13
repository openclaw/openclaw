import { note } from "../../../packages/terminal-core/src/note.js";
import { sanitizeDoctorNote } from "./emit-notes.js";

export function createDoctorChangesPanelSink(shouldRepair: boolean) {
  const pending: string[] = [];
  return {
    emit: (changeLines: readonly string[], options: { sanitize?: boolean } = {}) => {
      if (changeLines.length === 0) {
        return;
      }
      const body = changeLines.join("\n");
      const message = options.sanitize ? sanitizeDoctorNote(body) : body;
      if (shouldRepair) {
        pending.push(message);
        return;
      }
      note(message, "Doctor changes preview");
    },
    drain: (finalChanges?: readonly string[]) => [
      ...pending.splice(0),
      ...(finalChanges?.length ? [finalChanges.join("\n")] : []),
    ],
  };
}
