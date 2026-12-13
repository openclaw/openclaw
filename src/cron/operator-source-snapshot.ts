import {
  decodeGatewayOperatorRecoverySource,
  gatewayOperatorSnapshot,
} from "../gateway/operator-run-recovery-source.codec.js";
import type { CronStoredJob } from "./types.js";

export function readCronOperatorSnapshot(job: Pick<CronStoredJob, "operatorSource">) {
  return job.operatorSource
    ? gatewayOperatorSnapshot(decodeGatewayOperatorRecoverySource(job.operatorSource.source))
    : undefined;
}
