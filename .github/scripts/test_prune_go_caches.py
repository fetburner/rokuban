import json
import os
import re
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError

import prune_go_caches
from prune_go_caches import (
    _preflight,
    admit_cache_profiles,
    delete_cache,
    expected_generation_bytes,
    list_caches,
    stale_cache_ids,
)


GO_CACHE_PREFIX = "rokuban-go-cache-"
WORKFLOW_PATH = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "ci.yml"


def cache(cache_id, key, created_at, ref="refs/heads/main", size=0):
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


def workflow_steps(job):
    return re.split(r"(?m)^      - ", job)[1:]


def step_with(job, marker):
    matches = [step for step in workflow_steps(job) if marker in step]
    if len(matches) != 1:
        raise AssertionError(f"expected one step containing {marker!r}, got {len(matches)}")
    return matches[0]


def input_value(step, name):
    match = re.search(rf"(?m)^          {re.escape(name)}: (.*)$", step)
    return match.group(1) if match else None


def restore_prefixes(step):
    match = re.search(
        r"(?m)^          restore-keys: \|?\n((?:^            [^\n]*\n)+)", step
    )
    return [line.strip() for line in match.group(1).splitlines()] if match else []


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

    def test_build_cache_retention_uses_numeric_generation_for_late_saves(self):
        caches = [
            cache(
                cache_id,
                f"rokuban-go-cache-race-linux-X64-go1.26.0-shard-0-dep-abc-{generation}",
                f"2026-01-{10 - cache_id:02d}T00:00:00Z",
            )
            for cache_id, generation in enumerate(range(1, 10), start=1)
        ]
        # The oldest source generation was saved last; numeric run generation wins.
        self.assertEqual(stale_cache_ids(caches), list(range(1, 9)))

    def test_e2e_restore_prefix_matches_same_and_different_shards(self):
        _, jobs = workflow_jobs()
        job = jobs["browser-e2e-shard"]
        restore = step_with(job, "id: go-e2e-cache")
        key = input_value(restore, "key")
        prefixes = restore_prefixes(restore)
        self.assertIsNotNone(key)
        self.assertEqual(len(prefixes), 2)
        current_generation_prefix = key.removesuffix("-${{ github.run_number }}") + "-"
        self.assertEqual(prefixes[0], current_generation_prefix)
        other_shard_key = key.replace("${{ matrix.shard }}", "another-shard")
        self.assertNotEqual(other_shard_key, key)
        self.assertTrue(other_shard_key.startswith(prefixes[1]))
        self.assertNotIn("matrix.shard", prefixes[1])
        self.assertIn("hashFiles('go.mod', 'go.sum')", prefixes[0])
        self.assertIn("steps.go-e2e-dirs.outputs.goversion", prefixes[1])

    def test_build_restore_keys_and_saves_share_full_generation_identity(self):
        _, jobs = workflow_jobs()
        writers = {
            "browser-e2e-shard": ("go-e2e-cache", "Save Go E2E fixture build cache"),
            "test-shard": ("race-cache", "Save go race build cache"),
            "mysql-contract-test": ("mysql-go-cache", "Save MySQL contract build cache"),
            "browser-s3-302": ("browser-s3-go-cache", "Save S3 fixture build cache"),
        }
        for job_name, (restore_id, save_name) in writers.items():
            with self.subTest(job=job_name):
                restore = step_with(jobs[job_name], f"id: {restore_id}")
                save = step_with(jobs[job_name], f"name: {save_name}")
                restore_key = input_value(restore, "key")
                save_key = input_value(save, "key")
                self.assertEqual(restore_key, save_key)
                self.assertTrue(restore_key.endswith("-${{ github.run_number }}"))
                for identity in (
                    "${{ runner.os }}",
                    "${{ runner.arch }}",
                    "outputs.goos",
                    "outputs.goarch",
                    "outputs.goversion",
                    "hashFiles('go.mod', 'go.sum')",
                ):
                    self.assertIn(identity, restore_key)
                prefixes = restore_prefixes(restore)
                self.assertTrue(prefixes)
                self.assertTrue(restore_key.startswith(prefixes[0]))
                rendered_key = restore_key
                rendered_prefix = prefixes[0]
                for expression, value in (
                    ("${{ runner.os }}", "Linux"),
                    ("${{ runner.arch }}", "X64"),
                    ("${{ steps.go-dirs.outputs.goos }}", "linux"),
                    ("${{ steps.go-dirs.outputs.goarch }}", "amd64"),
                    ("${{ steps.go-dirs.outputs.goversion }}", "go1.26.0"),
                    ("${{ steps.mysql-go-dirs.outputs.goos }}", "linux"),
                    ("${{ steps.mysql-go-dirs.outputs.goarch }}", "amd64"),
                    ("${{ steps.mysql-go-dirs.outputs.goversion }}", "go1.26.0"),
                    ("${{ steps.browser-s3-go-dirs.outputs.goos }}", "linux"),
                    ("${{ steps.browser-s3-go-dirs.outputs.goarch }}", "amd64"),
                    ("${{ steps.browser-s3-go-dirs.outputs.goversion }}", "go1.26.0"),
                    ("${{ steps.go-e2e-dirs.outputs.goos }}", "linux"),
                    ("${{ steps.go-e2e-dirs.outputs.goarch }}", "amd64"),
                    ("${{ steps.go-e2e-dirs.outputs.goversion }}", "go1.26.0"),
                    ("${{ matrix.id }}", "0"),
                    ("${{ matrix.shard }}", "1"),
                    ("${{ github.run_number }}", "100"),
                    ("${{ runner.os }}", "Linux"),
                    ("${{ runner.arch }}", "X64"),
                ):
                    rendered_key = rendered_key.replace(expression, value)
                    rendered_prefix = rendered_prefix.replace(expression, value)
                rendered_key = rendered_key.replace("hashFiles('go.mod', 'go.sum')", "deps-a")
                rendered_prefix = rendered_prefix.replace("hashFiles('go.mod', 'go.sum')", "deps-a")
                self.assertTrue(rendered_key.startswith(rendered_prefix))
                # A dependency or Go toolchain change must no longer match the fallback prefix.
                self.assertFalse(rendered_key.replace("go1.26.0", "go1.27.0").startswith(rendered_prefix))
                self.assertFalse(rendered_key.replace("deps-a", "deps-b").startswith(rendered_prefix))

    def test_module_cache_keys_are_exact_dependency_keys_without_fallback(self):
        _, jobs = workflow_jobs()
        for job_name, restore_id, save_name in (
            ("browser-e2e-shard", "go-e2e-module-cache", "Save E2E module cache"),
            ("test-shard", "race-module-cache", "Save race module cache"),
            ("mysql-contract-test", "mysql-module-cache", "Save MySQL module cache"),
            ("browser-s3-302", "browser-s3-module-cache", "Save browser S3 module cache"),
        ):
            with self.subTest(job=job_name):
                restore = step_with(jobs[job_name], f"id: {restore_id}")
                save = step_with(jobs[job_name], f"name: {save_name}")
                key = input_value(restore, "key")
                self.assertEqual(key, input_value(save, "key"))
                self.assertIn("hashFiles('go.mod', 'go.sum')", key)
                self.assertEqual(restore_prefixes(restore), [])

    def test_only_deletes_main_branch_entries_in_managed_namespace(self):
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

    def test_legacy_retirement_is_main_only_and_scoped_to_old_go_namespaces(self):
        initial = [
            cache(1, "go-race-build-old", "2026-01-01T00:00:00Z", size=100),
            cache(2, "go-e2e-build-old", "2026-01-01T00:00:00Z", size=100),
            cache(3, "go-race-build-pr", "2026-01-01T00:00:00Z", ref="refs/pull/7/merge"),
            cache(4, "setup-go-linux", "2026-01-01T00:00:00Z", size=100),
            cache(5, "generated-diff-v1", "2026-01-01T00:00:00Z", size=100),
        ]
        after_retirement = initial[2:]
        with (
            mock.patch("prune_go_caches.list_caches", side_effect=[initial, after_retirement]),
            mock.patch("prune_go_caches.delete_cache") as delete,
        ):
            allowed, retired, pruned, other_size, _ = _preflight(
                "https://api.github.com", "fetburner/rokuban", "token",
                "abc", {"race": {"0"}}, 0
            )
        self.assertEqual([call.args[-1] for call in delete.call_args_list], [1, 2])
        self.assertEqual((retired, pruned), (2, 0))
        self.assertEqual(allowed, {"race:0"})
        self.assertEqual(other_size, 200)

    def test_preflight_denies_profiles_without_headroom(self):
        dependency_hash = "abc"
        required_profiles = {"race": {"0"}}
        caches = [
            cache(1, "rokuban-go-cache-race-linux-X64-go1.26.0-shard-0-dep-abc-20", "2026-01-03T00:00:00Z", size=100),
            cache(2, "buildkit-shared-cache", "2026-01-01T00:00:00Z", size=98 * 1024**3 // 10),
        ]
        with (
            mock.patch("prune_go_caches.list_caches", side_effect=[caches, caches]),
            mock.patch("prune_go_caches.delete_cache") as delete,
        ):
            allowed, retired, pruned, _, _ = _preflight(
                "https://api.github.com", "fetburner/rokuban", "token",
                dependency_hash, required_profiles, 0
            )
        self.assertEqual(allowed, set())
        self.assertEqual((retired, pruned), (0, 0))
        delete.assert_not_called()

    def test_preflight_admits_profile_with_nonempty_cache_and_headroom(self):
        dependency_hash = "abc"
        required_profiles = {"race": {"0"}}
        caches = [
            cache(1, "rokuban-go-cache-race-linux-X64-go1.26.0-shard-0-dep-abc-20", "2026-01-03T00:00:00Z", size=100 * 1024**2),
            cache(2, "buildkit-shared-cache", "2026-01-01T00:00:00Z", size=6 * 1024**3),
        ]
        with mock.patch("prune_go_caches.list_caches", side_effect=[caches, caches]):
            allowed, _, pruned, _, _ = _preflight(
                "https://api.github.com", "fetburner/rokuban", "token",
                dependency_hash, required_profiles, 5
            )
        self.assertEqual(allowed, {"race:0"})
        self.assertEqual(pruned, 0)

    def test_preflight_refreshes_after_compacting_a_realistic_two_generation_namespace(self):
        dependency_hash = "a" * 40
        build_profiles = (
            ("race-linux-X64-linux-amd64-go1.26.0-0", 800 * 1024**2),
            ("e2e-linux-X64-linux-amd64-go1.26.0", 300 * 1024**2),
            ("mysql-linux-X64-linux-amd64-go1.26.0-race", 50 * 1024**2),
            ("browser-linux-X64-linux-amd64-go1.26.0-s3fixture", 78 * 1024**2),
        )
        caches = []
        next_id = 1
        for generation in (20, 21):
            for profile, size in build_profiles:
                shard = "-1" if profile.startswith("e2e-") else ""
                caches.append(
                    cache(
                        next_id,
                        f"rokuban-go-cache-{profile}-{dependency_hash}{shard}-{generation}",
                        f"2026-01-{generation:02d}T00:00:00Z",
                        size=size,
                    )
                )
                next_id += 1
        for module_lane in ("race-0", "e2e-1", "mysql", "browser"):
            caches.append(
                cache(
                    next_id,
                    f"rokuban-go-cache-module-{module_lane}-{dependency_hash}",
                    "2026-01-01T00:00:00Z",
                    size=75 * 1024**2,
                )
            )
            next_id += 1
        caches.append(
            cache(99, "buildkit-shared-cache", "2026-01-01T00:00:00Z", size=69 * 1024**3 // 10)
        )

        required_profiles = {
            "race": {"0"},
            "e2e": {"1"},
            "mysql": {"all"},
            "browser": {"all"},
        }
        with (
            mock.patch("prune_go_caches.list_caches", side_effect=[caches, caches]),
            mock.patch("prune_go_caches.delete_cache") as delete,
        ):
            allowed, _, pruned, other_size, expected = _preflight(
                "https://api.github.com",
                "fetburner/rokuban",
                "token",
                dependency_hash,
                required_profiles,
                0,
            )

        old_generation_ids = list(range(1, 5))
        self.assertEqual(allowed, {"race:0", "e2e:1", "mysql:all", "browser:all"})
        self.assertGreaterEqual(pruned, len(old_generation_ids))
        self.assertEqual(expected, 1228 * 1024**2 * 110 // 100)
        self.assertEqual(other_size, 69 * 1024**3 // 10)
        deleted_ids = [call.args[-1] for call in delete.call_args_list]
        self.assertTrue(set(old_generation_ids).issubset(deleted_ids))
        self.assertTrue(set(range(5, 9)).isdisjoint(deleted_ids))

    def test_preflight_rotates_profiles_with_observed_repository_headroom(self):
        dependency_hash = "c" * 40
        profile_sizes = {
            "race:0": 348_033_703,
            "race:1": 431_162_940,
            "race:2": 328_801_525,
            "e2e:1": 95_623_991,
            "e2e:4": 86_418_667,
            "e2e:5": 163_457_655,
            "mysql:all": 58_183_426,
            "browser:all": 64_289_997,
        }
        caches = []
        cache_id = 1
        for profile, size in profile_sizes.items():
            group, slot = profile.split(":")
            if group == "race":
                key = f"rokuban-go-cache-race-linux-X64-linux-amd64-go1.26.0-{slot}-{dependency_hash}-20"
            elif group == "e2e":
                key = f"rokuban-go-cache-e2e-linux-X64-linux-amd64-go1.26.0-{dependency_hash}-{slot}-20"
            elif group == "mysql":
                key = f"rokuban-go-cache-mysql-linux-X64-linux-amd64-go1.26.0-race-{dependency_hash}-20"
            else:
                key = f"rokuban-go-cache-browser-linux-X64-linux-amd64-go1.26.0-s3fixture-{dependency_hash}-20"
            caches.append(cache(cache_id, key, "2026-01-03T00:00:00Z", size=size))
            cache_id += 1

        module_profiles = (
            ("race", "0", 0),
            ("race", "1", 0),
            ("race", "2", 0),
            ("e2e", "1", 0),
            ("e2e", "4", 0),
            ("e2e", "5", 0),
            ("mysql", "all", 25_164_348),
            ("browser", "all", 34_791_888),
        )
        for group, slot, size in module_profiles:
            key = f"rokuban-go-cache-module-{group}-{slot}-{dependency_hash}" if slot != "all" else f"rokuban-go-cache-module-{group}-{dependency_hash}"
            caches.append(cache(cache_id, key, "2026-01-03T00:00:00Z", size=size))
            cache_id += 1

        other_size = 7_917_333_000 + 180 * 1024**2
        caches.append(cache(90, "unrelated-main-cache", "2026-01-01T00:00:00Z", size=7_917_333_000))
        caches.append(cache(91, "unrelated-pr-cache", "2026-01-01T00:00:00Z", ref="refs/pull/9/merge", size=180 * 1024**2))
        required_profiles = {
            "race": {"0", "1", "2"},
            "e2e": {"1", "4", "5"},
            "mysql": {"all"},
            "browser": {"all"},
        }

        source_lists = [caches for _ in range(16)]
        with (
            mock.patch("prune_go_caches.list_caches", side_effect=source_lists),
            mock.patch("prune_go_caches.delete_cache"),
        ):
            decisions = [
                _preflight(
                    "https://api.github.com",
                    "fetburner/rokuban",
                    "token",
                    dependency_hash,
                    required_profiles,
                    run_number,
                )[0]
                for run_number in range(8)
            ]

        all_profiles = set(profile_sizes)
        self.assertGreater(expected_generation_bytes(caches, dependency_hash, required_profiles), 726_977_964)
        self.assertEqual(sum(profile_sizes.values()) + 25_164_348 + 34_791_888, 1_635_928_140)
        self.assertTrue(all(decision for decision in decisions))
        self.assertTrue(all(decision != all_profiles for decision in decisions))
        self.assertEqual(set.union(*decisions), all_profiles)
        self.assertTrue(any(decisions[index] != decisions[index + 1] for index in range(7)))

    def test_admission_denies_when_no_single_profile_fits(self):
        dependency_hash = "d" * 40
        required_profiles = {"race": {"0"}, "e2e": {"1"}, "mysql": {"all"}, "browser": {"all"}}
        selected = admit_cache_profiles([], dependency_hash, required_profiles, 1_000_000, 0)
        self.assertEqual(selected, set())

    def test_partial_existing_profile_set_reserves_missing_main_writers(self):
        dependency_hash = "b" * 40
        caches = [
            cache(
                1,
                f"rokuban-go-cache-mysql-linux-X64-linux-amd64-go1.26.0-race-{dependency_hash}-20",
                "2026-01-01T00:00:00Z",
                size=60 * 1024**2,
            ),
            cache(
                2,
                f"rokuban-go-cache-module-mysql-{dependency_hash}",
                "2026-01-01T00:00:00Z",
                size=25 * 1024**2,
            ),
        ]
        required_profiles = {
            "race": {"0", "1", "2"},
            "e2e": {"1", "4", "5"},
            "mysql": {"all"},
            "browser": {"all"},
        }
        estimate = expected_generation_bytes(caches, dependency_hash, required_profiles)
        self.assertGreater(estimate, 1800 * 1024**2)

    def test_first_generation_is_admitted_after_legacy_capacity_is_freed(self):
        caches = [cache(1, "buildkit-shared-cache", "2026-01-01T00:00:00Z", size=6 * 1024**3)]
        with mock.patch("prune_go_caches.list_caches", side_effect=[caches, caches]):
            allowed, _, _, _, expected = _preflight(
                "https://api.github.com", "fetburner/rokuban", "token",
                "abc", {"race": {"0"}}, 0
            )
        self.assertEqual(allowed, {"race:0"})
        self.assertEqual(expected, 510_027_366)

    def test_preflight_preserves_pruned_build_sizes_for_admission_estimate(self):
        dependency_hash = "e" * 40
        caches = []
        for slot, day in enumerate((1, 2, 3)):
            caches.append(
                cache(
                    slot + 1,
                    f"rokuban-go-cache-race-linux-X64-linux-amd64-go1.26.0-{slot}-{dependency_hash}-20",
                    f"2026-01-{day:02d}T00:00:00Z",
                    size=800 * 1024**2,
                )
            )
            caches.append(
                cache(
                    slot + 4,
                    f"rokuban-go-cache-module-race-{slot}-{dependency_hash}",
                    f"2026-01-{day:02d}T00:00:00Z",
                )
            )

        caches.append(
            cache(
                90,
                "unrelated-workflow-cache",
                "2026-01-01T00:00:00Z",
                size=7784 * 1024**2,
            )
        )

        with (
            mock.patch("prune_go_caches.list_caches", side_effect=[caches, caches]),
            mock.patch("prune_go_caches.delete_cache") as delete,
        ):
            allowed, _, pruned, _, expected = _preflight(
                "https://api.github.com",
                "fetburner/rokuban",
                "token",
                dependency_hash,
                {"race": {"0", "1", "2"}},
                20,
            )

        self.assertEqual(pruned, 1)
        self.assertIn(1, [call.args[-1] for call in delete.call_args_list])
        self.assertEqual(expected, 3 * 800 * 1024**2 * 110 // 100)
        self.assertEqual(allowed, set())

    def test_main_parses_writer_matrices_and_fails_closed_on_api_error(self):
        environment = {
            "GITHUB_REPOSITORY": "fetburner/rokuban",
            "GH_TOKEN": "test-token",
            "GITHUB_API_URL": "https://api.github.com",
            "GO_DEPENDENCY_HASH": "f" * 40,
            "GITHUB_RUN_NUMBER": "20",
            "GO_TEST_MATRIX": json.dumps({"include": [{"id": 0}, {"id": 1}]}),
            "GO_E2E_MATRIX": json.dumps(
                {"include": [{"shard": 1, "needs_go": True}, {"shard": 2, "needs_go": False}]}
            ),
            "GO_RUN_MYSQL_CONTRACT": "true",
            "GO_RUN_BROWSER_S3_302": "false",
        }

        with tempfile.TemporaryDirectory() as directory:
            output_path = Path(directory) / "github-output"
            with (
                mock.patch.dict(os.environ, {**environment, "GITHUB_OUTPUT": str(output_path)}, clear=True),
                mock.patch("prune_go_caches.list_caches", return_value=[]),
                mock.patch("prune_go_caches.delete_cache"),
                redirect_stdout(StringIO()),
            ):
                self.assertEqual(prune_go_caches.main(), 0)
            self.assertEqual(
                output_path.read_text(encoding="utf-8"),
                'go_cache_profiles=["e2e:1", "mysql:all", "race:0", "race:1"]\n',
            )

        with tempfile.TemporaryDirectory() as directory:
            output_path = Path(directory) / "github-output"
            with (
                mock.patch.dict(os.environ, {**environment, "GITHUB_OUTPUT": str(output_path)}, clear=True),
                mock.patch("prune_go_caches.list_caches", side_effect=RuntimeError("API unavailable")),
                mock.patch("prune_go_caches.delete_cache"),
                redirect_stdout(StringIO()),
                redirect_stderr(StringIO()),
            ):
                self.assertEqual(prune_go_caches.main(), 0)
            self.assertEqual(output_path.read_text(encoding="utf-8"), "go_cache_profiles=[]\n")

    def test_list_caches_paginates_all_refs(self):
        first_page = {"actions_caches": [{"id": item} for item in range(100)]}
        second_page = {"actions_caches": [{"id": 100}]}
        with mock.patch(
            "prune_go_caches._api_json",
            side_effect=[(first_page, {}), (second_page, {})],
        ) as api_json:
            result = list_caches("https://api.github.com", "fetburner/rokuban", "token")
        self.assertEqual(len(result), 101)
        self.assertIn("page=1", api_json.call_args_list[0].args[0])
        self.assertIn("page=2", api_json.call_args_list[1].args[0])
        self.assertNotIn("ref=", api_json.call_args_list[0].args[0])

    def test_api_listing_failure_fails_closed(self):
        failure = HTTPError("https://api.github.com", 500, "server error", None, None)
        with mock.patch("prune_go_caches._api_json", side_effect=failure):
            with self.assertRaises(HTTPError):
                list_caches("https://api.github.com", "fetburner/rokuban", "token")

    def test_concurrent_delete_404_is_accepted_but_other_errors_surface(self):
        missing = HTTPError("https://api.github.com", 404, "not found", None, None)
        with mock.patch("prune_go_caches.urllib.request.urlopen", side_effect=missing):
            delete_cache("https://api.github.com", "fetburner/rokuban", "token", 1)

        failure = HTTPError("https://api.github.com", 500, "server error", None, None)
        with mock.patch("prune_go_caches.urllib.request.urlopen", side_effect=failure):
            with self.assertRaises(HTTPError):
                delete_cache("https://api.github.com", "fetburner/rokuban", "token", 2)

    def test_main_cache_saves_and_pruning_permission_are_main_only(self):
        workflow, jobs = workflow_jobs()
        writers = ("browser-e2e-shard", "test-shard", "mysql-contract-test", "browser-s3-302")
        profile_by_job = {
            "browser-e2e-shard": "format('e2e:{0}', matrix.shard)",
            "test-shard": "format('race:{0}', matrix.id)",
            "mysql-contract-test": "'mysql:all'",
            "browser-s3-302": "'browser:all'",
        }
        for name in writers:
            self.assertIn("test-timings", jobs[name].split("needs:", 1)[1].splitlines()[0], name)
            self.assertIn("always()", jobs[name], name)
            steps = workflow_steps(jobs[name])
            save_steps = [step for step in steps if "uses: actions/cache/save@v6" in step]
            self.assertTrue(save_steps, name)
            for step in save_steps:
                condition = re.search(r"(?m)^        if: (.+)$", step)
                self.assertIsNotNone(condition, name)
                self.assertIn("github.event_name == 'push'", condition.group(1), name)
                self.assertIn("github.ref == 'refs/heads/main'", condition.group(1), name)
                self.assertIn("needs.test-timings.outputs.go_cache_profiles || '[]'", condition.group(1), name)
                self.assertIn(profile_by_job[name], condition.group(1), name)
                self.assertIn("continue-on-error: true", step, name)

        admission = jobs["test-timings"]
        self.assertIn("github.event_name == 'push'", admission)
        self.assertIn("github.ref == 'refs/heads/main'", admission)
        self.assertIn("timeout-minutes: 2", admission)
        self.assertIn("actions: write", admission)
        self.assertIn("python3 .github/scripts/prune_go_caches.py", admission)
        self.assertIn("go_cache_profiles: ${{ steps.admission.outputs.go_cache_profiles }}", admission)
        self.assertEqual(
            [name for name, block in jobs.items() if "actions: write" in block],
            ["test-timings"],
        )
        self.assertNotIn("concurrency:", workflow)

        aggregate = jobs["test"]
        self.assertIn("actions/download-artifact@v8", aggregate)
        self.assertIn("key: go-test-timings-${{ github.run_id }}", aggregate)
        self.assertGreaterEqual(aggregate.count("continue-on-error: true"), 2)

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
