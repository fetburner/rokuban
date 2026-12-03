# Go cache verification for issue 2406

Implementation reviewed: local d41fd3390240d13c548ac378af56583ec21a0ec1; same tree on implementation branch at 920b2421b60e4af6a2e24d042826ba794c0a1705.
Base main: 5a13c172b88beb69497a8e656a84f65351bd3fbc; baseline CI run 46915302558.

The CI workflow in this verification branch has ONLY its push branch filter changed to run full push-mode tests here. The main-only cache preflight and all new cache writers remain disabled on this branch. The implementation branch has the production trigger unchanged. The verification branch also disables its own SHA image publication.

## Actual runner measurements

All times are seconds. These are compilation measurements; MySQL contract test execution and browser execution are not shortened or skipped by the implementation.

| Workload | Empty GOCACHE compile | Module restore | Build restore | Warm compile | New build save | Restore + warm compile + save |
|---|---:|---:|---:|---:|---:|---:|
| MySQL race test binaries | 26.99 | 1.510 | 1.921 | 1.33 | 2.529 | 7.29 |
| S3 fixture | 23.68 | 1.911 | 2.175 | 1.32 | 2.972 | 8.38 |

Cold/fresh archives: MySQL 53,087,019 bytes; S3 63,755,860 bytes.
Used-module archives: MySQL 25,164,348 bytes; S3 34,791,888 bytes.
Changed-source compilation: MySQL 5.061s; S3 1.08s. Both rebuilt binaries were executed and produced newly inserted init panic markers, proving the new source was used. These temporary source probes were confined to verification and removed before saving compilation-cache archives.

Measurements:
- https://github.com/fetburner/rokuban/actions/runs/47026029057 (cold)
- https://github.com/fetburner/rokuban/actions/runs/47026874061 (warm, remote transfers, source changes)

The rejected full-module-download variant used 212,601,826 compressed bytes, took 9.47s to fill after used modules were present, 6.53s to save, and 10.01s to restore. The final implementation caches only used module sources per workload/shard.

## Review checks

18 Python helper/workflow tests pass locally on final implementation.
Five valid-code mutations fail by assertion: numeric generation ranking disabled, main ref discrimination removed, cache-save main guard removed, first restore key generation frozen, and toolchain key frozen.
Actionlint passes locally (local ShellCheck unavailable); full actionlint and the whole CI run on this verification push.
Earlier all six Go scripts test packages passed with -race -count=1 in run46979470809.

Cache capacity is intentionally best-effort from an API snapshot, with 256MiB margin and 10% observed build-size growth allowance. No distributed lock or main-workflow serialization is introduced. Headroom denial only disables optional new cache writes.
The cache-limit-settings GET endpoint returned402 in this repository, so no settings were changed; GitHub's documented binary10GB allowance is the fallback workflow admission budget.
