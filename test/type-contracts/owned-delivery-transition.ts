import { expectTypeOf } from "vitest";
import type { transitionOwnedDeliveryQueueEntryInDatabase } from "../../src/infra/delivery-queue-sqlite-claim.kernel.js";

type OwnedDeliveryTransition = Parameters<typeof transitionOwnedDeliveryQueueEntryInDatabase>[2];

const transition: OwnedDeliveryTransition = () => {};
expectTypeOf(transition).returns.toEqualTypeOf<undefined>();
expectTypeOf<() => Promise<void>>().not.toExtend<OwnedDeliveryTransition>();
expectTypeOf<() => PromiseLike<undefined>>().not.toExtend<OwnedDeliveryTransition>();
expectTypeOf<() => void>().not.toExtend<OwnedDeliveryTransition>();
