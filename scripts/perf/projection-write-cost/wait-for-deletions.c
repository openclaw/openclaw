#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/btrfs.h>
#include <stdio.h>
#include <sys/ioctl.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc != 2) {
    fputs("usage: wait-for-deletions <fixture-mount>\n", stderr);
    return 2;
  }
  int fd = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd == -1) {
    perror("open fixture mount");
    return 1;
  }
  // The CLI enumerates the whole B-tree, which requires administrator privileges.
  // This kernel wait observes only queued deletions. An empty queue returns ENOENT.
  struct btrfs_ioctl_subvol_wait wait = {.mode = BTRFS_SUBVOL_SYNC_WAIT_FOR_QUEUED};
  int result = ioctl(fd, BTRFS_IOC_SUBVOL_SYNC_WAIT, &wait);
  if (result == -1 && errno != ENOENT) {
    perror("wait for Btrfs subvolume deletion");
    close(fd);
    return 1;
  }
  close(fd);
  return 0;
}
