import { registerRolesEnglish } from "../../i18n/locales/en-roles.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { RoleDialogs } from "./role-dialogs.tsx";
import { useRoles } from "./use-roles.ts";
import "../../styles/roles.css";

registerEnglishCatalog(registerRolesEnglish);

export function RoleMakePermanentModal(props: {
  person: string;
  tools: readonly string[];
  clear: (tools: readonly string[]) => Promise<boolean>;
  onClose: () => void;
}) {
  const roles = useRoles();
  return (
    <RoleDialogs
      roles={roles}
      dialog={{
        kind: "make-permanent",
        person: props.person,
        tools: props.tools,
        clear: (tools) => props.clear(tools),
      }}
      onClose={() => props.onClose()}
      onOpen={() => {}}
    />
  );
}
