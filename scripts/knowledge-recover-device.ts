import { parseArgs } from "node:util";
import { recoverDevice } from "../extensions/knowledge/recovery-api.js";
import { runWithLocalStateOwner } from "../src/cli/local-state-owner.js";
import { resolveStateDir } from "../src/config/paths.js";

const text = { type: "string" } as const;
const {
  values: { vault, scope, request, from, to, apply },
} = parseArgs({
  options: { vault: text, scope: text, request: text, from: text, to: text, apply: text },
});
if (!vault || !scope || !request || !from || !to) {
  throw new Error("Supply --vault, --scope, --request, --from and --to.");
}
const result = await runWithLocalStateOwner({
  method: "knowledge.recoverDevice",
  params: {},
  target: "Knowledge store",
  onForeignOwner: "refuse",
  runLocal: async ({ env, localGatewayAbsent, assertCurrent }) => {
    if (!localGatewayAbsent) {
      throw new Error("Knowledge recovery requires exclusive offline ownership.");
    }
    return recoverDevice(
      { vault, scope, request, from, to, apply },
      { stateDir: resolveStateDir(env), assertCurrent },
    );
  },
});
console.log(JSON.stringify(result));
