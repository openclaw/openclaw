import type { UpdateDoctorWriteAuthority } from "../infra/update-doctor-result.js";

export function createDoctorWriteAuthority(
  authority: UpdateDoctorWriteAuthority,
): UpdateDoctorWriteAuthority {
  let owner: Parameters<NonNullable<UpdateDoctorWriteAuthority["lendPolicyCustody"]>>[0];
  const assertPolicy = authority.assertCurrent;
  return {
    ...authority,
    assertCurrent: () => (owner ? owner.assertCurrent(assertPolicy) : assertPolicy()),
    lendPolicyCustody: (next) => {
      owner = next;
    },
  };
}
