# Native retention receipt, v2026.12.10

The [tagged release](https://github.com/openclaw/openclaw/releases/tag/v2026.12.10) peels to `0f68edcaed4adacaf1ce2df4d887bf603949b664`. Its unmodified `scripts/pr merge-run 123 --retain-resources` (entrypoint blob `7fb8586883a525df5cdba56e1f650f105c081a9d`) wrote the receipt in a disposable native Git fixture. The fixture anchor matched all 3,250 files in the release wrapper inventory by path, mode and Git object ID. The GitHub and CI responses were simulated: the fork disabled branch auto-deletion, the squash succeeded, and the first comment lookup failed. The ordinary intent format is v1; the release explicitly writes v2 for this retention route.

`v2026.12.10.gitpack` contains the original intent, acceptance, and merged journal commits, their trees and blobs, and the pinned parent commits and tree objects needed by the local reader. It contains no wrapper source. It is a selective object pack, not a repository backup. To inspect it in an empty repository, run `git unpack-objects < /path/to/v2026.12.10.gitpack` and `git show 18c9bf28063dc9c21c3f98b9eb9c936056ef4db9:outcome.json`. CI loads that exact receipt without tags, history, or network.

The positive upgrade replay kept the original worktree, fork, binding, and receipt ref in place. The updated CLI at `364454ba4ebf3f3474b4a7e5e7c87dff3b4cccaf` correctly selected the bound release workflow; a second interrupted comment lookup left the receipt untouched. The native fixture then ran the updated completion implementation on that same OID and rechecked the terminal OID:

- Merged receipt: `18c9bf28063dc9c21c3f98b9eb9c936056ef4db9` (blob `09125e0749778dafcd39d2b42c3a1e9b2b4a6afb`).
- Retained receipt: `1baf63b4eec60c7791b05c39f67fb1c02a72cb50`.
- Cumulative fake merge mutations / comment posts: producer `1/0`, first successful completion `1/1`, repeat `1/1`. Neither completion pushed a ref.

The release receipt includes the original native checkout's device and inode. A fresh CI checkout cannot stand in for that directory. The companion test therefore loads the archived receipt unchanged and tests positive completion separately on a newly produced journal with real local resource identities.
