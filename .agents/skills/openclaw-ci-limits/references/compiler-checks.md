# Compiler checks

- Current extension-package-boundary checks request the 16-class in both the
  additional-check matrix and shared SDK producer; frozen targets retain the
  32-class. The existing two-CPU compiler reserve admits two children on the
  observed four-CPU 16-class allocation. Keep that resource guard authoritative.
  Compare equivalent workloads and cache states before claiming savings;
  historical 16/32-class runs also differed in compiler optimization. See
  `contributing/ci/routing-costs.md` for sizing evidence. No jobs, registrations,
  permissions, compiler checks, or hosted eligibility are added.
  Allow 40 minutes for the whole package-boundary job: hosted SDK preparation, 126 compiles and final checks exceeded 20 minutes; two 128-plugin validations exceeded 30 even after checks passed. Keep concurrency, inventory, receipt guards, canary and routing.
- The Plugin SDK API diff row also has a 30-minute whole-job budget. Two hosted
  runs spent 722 and 725 seconds rendering the base, then hit the former
  20-minute deadline during the candidate render. Keep both complete revision
  renders and the existing eight-CPU/24-GiB floor for two render workers;
  smaller hosts remain serial. Other additional-check groups retain 20 minutes.
