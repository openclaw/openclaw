import type { MemberRole } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { Picker } from "../../components/solid/select-picker.tsx";
import { roleText } from "./access-text.ts";
import { grantableRoles, roleOptions } from "./people-roles.ts";
import type { Role } from "./types.ts";

// The Control UI picker owns listbox navigation, dismissal, and focus restoration.
export function RolePicker(props: {
  role: MemberRole;
  roles: Role[];
  disabled: boolean;
  onSelect: (role: MemberRole) => void;
}) {
  return (
    <div class="ocid-access__role-picker">
      <Picker
        options={roleOptions(props.roles)}
        value={props.role}
        label={roleText("role")}
        searchable={false}
        disabled={props.disabled}
        onChange={(value) => {
          if (grantableRoles(props.roles).some((role) => role.name === value)) {
            props.onSelect(value);
          }
        }}
      />
    </div>
  );
}
