---
name: github-docker-upstream-starring
description: When asked to star GitHub projects used in Docker deployments, identify container software, verify canonical upstream repositories, and star only confirmed targets.
---

# GitHub Docker upstream starring

1. Inventory the relevant Compose, Dockerfile, and deployment manifests to distinguish locally authored images from third-party software actually used in containers. Record image names, build contexts, and labels/source URLs.
2. Resolve each third-party software image to its canonical upstream GitHub repository using authoritative project documentation, image metadata, or links from the project itself. Do not equate an image publisher with source-code ownership without evidence. Exclude local-only images and ambiguous/unverified mappings.
3. Deduplicate repository targets and check whether each is already starred using the authenticated GitHub account.
4. Star only the verified repositories the user requested. Verify each star action succeeded and report starred, already-starred, skipped/ambiguous, and failed targets separately.

Success means every starred repository is traceably connected to software present in the inspected Docker deployment, with no guessed mappings or claims beyond verified tool results.
