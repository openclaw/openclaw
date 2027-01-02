#include <atspi/atspi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum status { WAITING, VERIFIED, FAILED, OVERFLOW };

static gboolean is_heading(AtspiAccessible *node) {
  if (atspi_accessible_get_role(node, NULL) == ATSPI_ROLE_HEADING)
    return TRUE;
  // Some WebKitGTK releases shift AT-SPI role numbers but keep the HTML semantics.
  g_autoptr(GHashTable) attrs = atspi_accessible_get_attributes(node, NULL);
  if (!attrs)
    return FALSE;
  const char *tag = g_hash_table_lookup(attrs, "tag");
  return tag && strlen(tag) == 2 && tag[0] == 'h' && tag[1] >= '1' &&
         tag[1] <= '6' &&
         g_strcmp0(g_hash_table_lookup(attrs, "computed-role"), "heading") == 0 &&
         g_strcmp0(g_hash_table_lookup(attrs, "level"), tag + 1) == 0;
}

static enum status inspect(AtspiAccessible *node, const char *expected,
                           const char *failure, int *remaining) {
  if (--*remaining < 0)
    return OVERFLOW;
  g_autofree char *name = atspi_accessible_get_name(node, NULL);
  if (name && ((*expected && strcmp(name, expected) == 0) || strcmp(name, failure) == 0) &&
      is_heading(node)) {
    AtspiStateSet *states = atspi_accessible_get_state_set(node);
    gboolean visible = states && atspi_state_set_contains(states, ATSPI_STATE_VISIBLE) &&
                       atspi_state_set_contains(states, ATSPI_STATE_SHOWING);
    g_clear_object(&states);
    if (visible)
      return strcmp(name, failure) == 0 ? FAILED : VERIFIED;
  }
  int count = atspi_accessible_get_child_count(node, NULL);
  if (count > 500)
    return OVERFLOW;
  for (int i = count - 1; i >= 0; i--) {
    AtspiAccessible *child = atspi_accessible_get_child_at_index(node, i, NULL);
    if (!child)
      continue;
    enum status found = inspect(child, expected, failure, remaining);
    g_object_unref(child);
    if (found != WAITING)
      return found;
  }
  return WAITING;
}

int main(int argc, char **argv) {
  if ((argc != 1 && argc != 4) || atspi_init() != 0)
    return 1;
  atspi_set_timeout(1000, 1000);
  AtspiAccessible *desktop = atspi_get_desktop(0);
  if (!desktop)
    return 1;
  int count = atspi_accessible_get_child_count(desktop, NULL);
  if (argc == 1) {
    g_object_unref(desktop);
    atspi_exit();
    return count == 0 ? 0 : 1;
  }
  guint pid = (guint)strtoul(argv[1], NULL, 10);
  int remaining = 500;
  enum status found = WAITING;
  for (int i = 0; i < count && found == WAITING; i++) {
    AtspiAccessible *app = atspi_accessible_get_child_at_index(desktop, i, NULL);
    if (!app)
      continue;
    if (pid && atspi_accessible_get_process_id(app, NULL) == pid)
      found = inspect(app, argv[2], argv[3], &remaining);
    g_object_unref(app);
  }
  g_object_unref(desktop);
  atspi_exit();
  const char *const results[] = {"waiting", "verified", "failed", "overflow"};
  puts(results[found]);
  return 0;
}
