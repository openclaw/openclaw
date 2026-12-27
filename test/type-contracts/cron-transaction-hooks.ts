import { expectTypeOf } from "vitest";
import type { CronStoreTransactionHooks } from "../../src/cron/store/transaction-hooks.types.js";

type CronStoreHook = NonNullable<CronStoreTransactionHooks[keyof CronStoreTransactionHooks]>;

const hooks: CronStoreTransactionHooks = {
  beforeWrite() {},
  afterWrite() {},
  afterCommit() {},
};
expectTypeOf(hooks.beforeWrite!).returns.toEqualTypeOf<undefined>();
expectTypeOf<() => Promise<void>>().not.toExtend<CronStoreHook>();
expectTypeOf<() => PromiseLike<undefined>>().not.toExtend<CronStoreHook>();
expectTypeOf<() => void>().not.toExtend<CronStoreHook>();
