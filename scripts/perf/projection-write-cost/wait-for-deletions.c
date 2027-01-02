#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/btrfs.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

// Linux 6.13 introduced this fixed-width UAPI. Older build headers do not
// establish which operations the running kernel supports.
#ifndef BTRFS_IOC_SUBVOL_SYNC_WAIT
struct btrfs_ioctl_subvol_wait {
  __u64 subvolid;
  __u32 mode;
  __u32 count;
};
#define BTRFS_SUBVOL_SYNC_WAIT_FOR_ONE 0
#define BTRFS_SUBVOL_SYNC_COUNT 2
#define BTRFS_IOC_SUBVOL_SYNC_WAIT _IOW(BTRFS_IOCTL_MAGIC, 65, struct btrfs_ioctl_subvol_wait)
#endif

int main(int argc, char **argv) {
  if (argc != 2 && argc != 3) {
    fputs("usage: wait-for-deletions <fixture-mount> [deleted-subvolume-id]\n", stderr);
    return 2;
  }
  struct btrfs_ioctl_subvol_wait wait = {.mode = BTRFS_SUBVOL_SYNC_COUNT};
  if (argc == 3) {
    errno = 0;
    wait.subvolid = strtoull(argv[2], NULL, 10);
    if (errno || wait.subvolid < 256 || argv[2][strspn(argv[2], "0123456789")]) {
      fputs("expected a Btrfs subvolume ID\n", stderr);
      return 2;
    }
    wait.mode = BTRFS_SUBVOL_SYNC_WAIT_FOR_ONE;
  }
  int fd = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd == -1) {
    perror("open fixture mount");
    return 1;
  }
  // The cleaner dequeues a snapshot before dropping it. Only the captured ID
  // can tell us when that work is done; an already dropped ID returns ENOENT.
  int result = ioctl(fd, BTRFS_IOC_SUBVOL_SYNC_WAIT, &wait);
  int error = errno;
  close(fd);
  if (result == -1 && argc == 2 && error == ENOTTY) {
    puts("unsupported");
    return 0;
  }
  if (result == -1 && !(argc == 3 && error == ENOENT)) {
    errno = error;
    perror("wait for Btrfs subvolume deletion");
    return 1;
  }
  if (argc == 2 && wait.count) {
    fputs("expected an idle Btrfs fixture\n", stderr);
    return 1;
  }
  return 0;
}
