---
name: docker-miner-fleet-rollout
description: When restoring Docker mining fleets, reconcile known workers, start resource-safe batches, and prove pool shares before continuing.
---

# Docker miner fleet rollout

Bring authorized offline Docker miners online without destabilizing hosts, and prove each started worker contributes to the pool.

1. Reconcile the documented inventory with pool-client metrics; treat inventory totals as estimates until workers are observed, and identify which groups/hosts remain unverified.
2. Before starting a host's workers, inspect its live available RAM and swap, the miner's exact worker identity/configuration, and the pool endpoint. Respect any user-set resource floor. Do not alter host configuration, reclaim/reset swap, or cross an approval boundary to make capacity.
3. Start only miners positively identified as stopped and configured for the intended pool. Use small batches sized to current headroom; reduce batch size near the resource floor.
4. After each batch, recheck host memory/swap and each miner's identity, running state, and mining telemetry; then verify the pool client count and accepted shares for the batch. An API acceptance or connected client alone is not proof of productive mining.
5. Stop adding workers when the resource floor is reached, metrics regress, or host authorization/access is missing. Continue on other independently authorized hosts only after their resources and network path are verified.
6. Report observed pool totals separately from inventory estimates, list blocked groups and exact prerequisites, and record substantive progress in the established project knowledge note. Success means each claimed worker is running/mining and has produced pool shares, with host reserves still above the applicable floor.
