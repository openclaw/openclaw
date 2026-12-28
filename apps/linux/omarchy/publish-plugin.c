// Publish on the plugin filesystem. A populated plugin directory cannot be
// replaced atomically with POSIX rename; Linux exchange leaves its old tree
// in staging for recovery until the shell has accepted the new generation.
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    unsigned flags;
    if (strcmp(argv[1], "exchange") == 0) flags = RENAME_EXCHANGE;
    else if (strcmp(argv[1], "create") == 0) flags = RENAME_NOREPLACE;
    else return 2;
    if (renameat2(AT_FDCWD, argv[2], AT_FDCWD, argv[3], flags) == 0) return 0;
    perror("Could not publish the Omarchy plugin");
    return 1;
}
