import unittest

from prune_go_caches import CACHE_PREFIX, MAIN_REF, stale_cache_ids


def cache(cache_id, key, created_at, ref=MAIN_REF):
    return {"id": cache_id, "key": key, "created_at": created_at, "ref": ref}


class PruneGoCachesTest(unittest.TestCase):
    def test_keeps_two_module_dependency_generations(self):
        caches = [
            cache(1, f"{CACHE_PREFIX}module-old", "2026-01-01T00:00:00Z"),
            cache(2, f"{CACHE_PREFIX}module-middle", "2026-01-02T00:00:00Z"),
            cache(3, f"{CACHE_PREFIX}module-new", "2026-01-03T00:00:00Z"),
        ]
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_build_cache_retention_is_bounded_across_toolchain_shard_and_dependency(self):
        caches = [
            cache(
                cache_id,
                f"{CACHE_PREFIX}race-linux-X64-go1.26.0-shard-{cache_id}-dep-{cache_id}-{generation}",
                f"2026-01-{cache_id:02d}T00:00:00Z",
            )
            for cache_id, generation in enumerate(range(1, 8), start=1)
        ]
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_only_deletes_main_branch_entries_in_the_new_namespace(self):
        caches = [
            cache(i, f"{CACHE_PREFIX}module-{i}", f"2026-01-{i:02d}T00:00:00Z")
            for i in range(1, 4)
        ]
        caches.extend(
            [
                cache(10, "setup-go-linux-go1.26.0-hash", "2026-01-01T00:00:00Z"),
                cache(
                    11,
                    f"{CACHE_PREFIX}module-pr-cache",
                    "2026-01-01T00:00:00Z",
                    ref="refs/pull/42/merge",
                ),
            ]
        )
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_run_generation_wins_over_late_save_of_an_older_run(self):
        caches = [
            cache(
                1,
                f"{CACHE_PREFIX}race-linux-X64-go1.26.0-shard-0-dep-abc-20",
                "2026-01-03T00:00:00Z",
            ),
            cache(
                2,
                f"{CACHE_PREFIX}race-linux-X64-go1.26.0-shard-0-dep-abc-19",
                "2026-01-04T00:00:00Z",
            ),
        ]
        self.assertEqual(stale_cache_ids(caches), [])


if __name__ == "__main__":
    unittest.main()
