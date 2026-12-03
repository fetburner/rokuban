import re
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError

from prune_go_caches import delete_cache, list_main_caches, stale_cache_ids


GO_CACHE_PREFIX = "rokuban-go-cache-"
MAIN_REF = "refs/heads/main"
WORKFLOW_PATH = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "ci.yml"


def cache(cache_id, key, created_at, ref=MAIN_REF, size=0):
    return {
        "id": cache_id,
        "key": key,
        "created_at": created_at,
        "ref": ref,
        "size_in_bytes": size,
    }


def workflow_jobs():
    workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
    headers = list(re.finditer(r"^  ([A-Za-z0-9_-]+):\n", workflow, re.MULTILINE))
    jobs = {}
    for index, match in enumerate(headers):
        end = headers[index + 1].start() if index + 1 < len(headers) else len(workflow)
        jobs[match.group(1)] = workflow[match.start() : end]
    return workflow, jobs


class PruneGoCachesTest(unittest.TestCase):
    def test_keeps_two_mysql_module_dependency_versions(self):
        caches = [
            cache(1, "rokuban-go-cache-module-mysql-old", "2026-01-01T00:00:00Z"),
            cache(2, "rokuban-go-cache-module-mysql-middle", "2026-01-02T00:00:00Z"),
            cache(3, "rokuban-go-cache-module-mysql-new", "2026-01-03T00:00:00Z"),
        ]
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_module_cache_lanes_are_bounded_across_shards_and_dependency_changes(self):
        caches = [
            cache(
                cache_id,
                f"rokuban-go-cache-module-e2e-shard-{cache_id}-dep-{cache_id}",
                f"2026-01-{cache_id:02d}T00:00:00Z",
            )
            for cache_id in range(1, 10)
        ]
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_build_cache_retention_is_bounded_across_profiles(self):
        caches = [
            cache(
                cache_id,
                f"rokuban-go-cache-race-linux-X64-go1.26.0-shard-{cache_id}-dep-{cache_id}-{generation}",
                f"2026-01-{10 - cache_id:02d}T00:00:00Z",
            )
            for cache_id, generation in enumerate(range(1, 10), start=1)
        ]
        # The oldest source generation was saved last; run generation, not created_at, wins.
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_e2e_restore_prefix_matches_same_and_different_shards(self):
        _, jobs = workflow_jobs()
        job = jobs["browser-e2e-shard"]
        key_match = re.search(
            r"(?m)^          key: (rokuban-go-cache-e2e-[^\n]+\$\{\{ github.run_number \}\})",
            job,
        )
        restore_match = re.search(
            r"(?m)^          restore-keys:\s*\|?\n((?:^            rokuban-go-cache-e2e-[^\n]*\n)+)",
            job,
        )
        self.assertIsNotNone(key_match)
        self.assertIsNotNone(restore_match)
        key = key_match.group(1)
        prefixes = [line.strip() for line in restore_match.group(1).splitlines()]
        self.assertEqual(len(prefixes), 2)
        self.assertIn("hashFiles('go.mod', 'go.sum')", key)
        self.assertTrue(key.startswith(prefixes[0]))
        other_shard_key = key.replace("${{ matrix.shard }}", "another-shard")
        self.assertNotEqual(other_shard_key, key)
        self.assertTrue(other_shard_key.startswith(prefixes[1]))
        self.assertNotIn("matrix.shard", prefixes[1])

    def test_only_deletes_main_branch_entries_in_the_new_namespace(self):
        caches = [
            cache(i, f"rokuban-go-cache-module-mysql-dep-{i}", f"2026-01-{i:02d}T00:00:00Z")
            for i in range(1, 4)
        ]
        caches.extend(
            [
                cache(10, "setup-go-linux-go1.26.0-hash", "2026-01-01T00:00:00Z"),
                cache(
                    11,
                    "rokuban-go-cache-module-mysql-pr-cache",
                    "2026-01-01T00:00:00Z",
                    ref="refs/pull/42/merge",
                ),
            ]
        )
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_total_size_limit_prunes_oldest_cache_only_in_our_namespace(self):
        caches = [
            cache(
                1,
                "rokuban-go-cache-race-linux-X64-go1.26.0-shard-0-dep-abc-20",
                "2026-01-03T00:00:00Z",
                size=3 * 1024**3,
            ),
            cache(
                2,
                "rokuban-go-cache-e2e-linux-X64-go1.26.0-shard-0-dep-def-21",
                "2026-01-04T00:00:00Z",
                size=3 * 1024**3,
            ),
            cache(
                3,
                "buildkit-shared-cache",
                "2026-01-01T00:00:00Z",
                size=6 * 1024**3,
            ),
        ]
        self.assertEqual(stale_cache_ids(caches), [1])

    def test_list_main_caches_paginates(self):
        first_page = {"actions_caches": [{"id": item} for item in range(100)]}
        second_page = {"actions_caches": [{"id": 100}]}
        with mock.patch(
            "prune_go_caches._api_json",
            side_effect=[(first_page, {}), (second_page, {})],
        ) as api_json:
            result = list_main_caches("https://api.github.com", "fetburner/rokuban", "token")
        self.assertEqual(len(result), 101)
        self.assertIn("page=1", api_json.call_args_list[0].args[0])
        self.assertIn("page=2", api_json.call_args_list[1].args[0])

    def test_api_listing_failure_fails_closed(self):
        failure = HTTPError("https://api.github.com", 500, "server error", None, None)
        with mock.patch("prune_go_caches._api_json", side_effect=failure):
            with self.assertRaises(HTTPError):
                list_main_caches("https://api.github.com", "fetburner/rokuban", "token")

    def test_concurrent_delete_404_is_accepted_but_other_errors_surface(self):
        missing = HTTPError("https://api.github.com", 404, "not found", None, None)
        with mock.patch("prune_go_caches.urllib.request.urlopen", side_effect=missing):
            delete_cache("https://api.github.com", "fetburner/rokuban", "token", 1)

        failure = HTTPError("https://api.github.com", 500, "server error", None, None)
        with mock.patch("prune_go_caches.urllib.request.urlopen", side_effect=failure):
            with self.assertRaises(HTTPError):
                delete_cache("https://api.github.com", "fetburner/rokuban", "token", 2)

    def test_cache_saves_and_pruning_permission_are_main_only(self):
        workflow, jobs = workflow_jobs()
        writers = ("browser-e2e-shard", "test-shard", "mysql-contract-test", "browser-s3-302")
        for name in writers:
            steps = re.split(r"(?m)^      - ", jobs[name])[1:]
            save_steps = [step for step in steps if "uses: actions/cache/save@v6" in step]
            self.assertTrue(save_steps, name)
            for step in save_steps:
                condition = re.search(r"(?m)^        if: (.+)$", step)
                self.assertIsNotNone(condition, name)
                self.assertIn("github.event_name == 'push'", condition.group(1), name)
                self.assertIn("github.ref == 'refs/heads/main'", condition.group(1), name)

        timing_job = jobs["test-timings"]
        self.assertIn("always() && github.event_name == 'push'", timing_job)
        self.assertIn("github.ref == 'refs/heads/main'", timing_job)
        self.assertIn("actions: write", timing_job)
        self.assertIn("needs: [test-shard, browser-e2e, browser-s3-302, mysql-contract-test]", timing_job)
        self.assertIn("if: always()", timing_job)
        self.assertIn("continue-on-error: true", timing_job)
        self.assertIn("python3 .github/scripts/prune_go_caches.py", timing_job)
        self.assertEqual(
            [name for name, block in jobs.items() if "actions: write" in block],
            ["test-timings"],
        )

        generated = jobs["generated-diff"]
        self.assertNotIn(GO_CACHE_PREFIX, generated)
        self.assertIn("cache-dependency-path:", generated)
        self.assertIn("sqlc.yaml", generated)

    def test_tests_and_fail_closed_required_checks_are_preserved(self):
        _, jobs = workflow_jobs()
        self.assertIn("-race -p 8 -count=1", jobs["test-shard"])
        self.assertIn("go test -race -count=1", jobs["mysql-contract-test"])
        self.assertIn("go build -tags s3conformance", jobs["browser-s3-302"])
        self.assertIn("-count=1", jobs["browser-e2e-shard"])
        self.assertIn("allowed-skips:", jobs["browser-e2e"])
        self.assertIn("allowed-skips:", jobs["test"])
        self.assertIn("allowed-skips:", jobs["mirakc-conformance"])
        for required_job in ("browser-e2e", "test", "mirakc-conformance"):
            self.assertIn(required_job, jobs)


if __name__ == "__main__":
    unittest.main()
