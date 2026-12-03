#!/usr/bin/env python3
"""Best-effort admission for bounded main-branch Go build-cache saves."""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from typing import Any


CACHE_PREFIX = "rokuban-go-cache-"
MAIN_REF = "refs/heads/main"
LEGACY_PREFIXES = ("go-race-build-", "go-e2e-build-")
# Use the documented 10 GiB Actions cache budget as this workflow's admission
# budget, with room for unrelated workflows. This is a snapshot, not a lock.
ADMISSION_BUDGET_BYTES = 10 * 1024**3
SAFETY_MARGIN_BYTES = 256 * 1024**2
NAMESPACE_SIZE_LIMIT_BYTES = 2 * 1024**3
COLD_GENERATION_RESERVE_BYTES = 2 * 1024**3
BUILD_GENERATION_MARGIN_PERCENT = 10
PROFILE_RESERVES = {
    "race": 384 * 1024**2,
    "e2e": 128 * 1024**2,
    "mysql": 64 * 1024**2,
    "browser": 70 * 1024**2,
}
MODULE_PROFILE_RESERVES = {
    "race": 64 * 1024**2,
    "e2e": 64 * 1024**2,
    "mysql": 32 * 1024**2,
    "browser": 40 * 1024**2,
}
RETENTION_LIMITS = {
    "race": 8,
    "e2e": 8,
    "mysql": 2,
    "browser": 2,
    "module-race": 8,
    "module-e2e": 8,
    "module-mysql": 2,
    "module-browser": 2,
}


def cache_group(key: str) -> str:
    """Return the workload lane after the dedicated Rokuban namespace."""
    parts = key[len(CACHE_PREFIX) :].split("-")
    if parts[0] == "module" and len(parts) > 1:
        return "-".join(parts[:2])
    return parts[0]


def _rank(cache: dict[str, Any]) -> tuple[int, str, int]:
    """Prefer newer build generations, then newer cache archives."""
    key = str(cache.get("key", ""))
    suffix = key.rsplit("-", maxsplit=1)[-1]
    generation = int(suffix) if suffix.isdecimal() else 0
    return generation, str(cache.get("created_at", "")), int(cache.get("id", 0))


def is_managed_main_cache(cache: dict[str, Any]) -> bool:
    return str(cache.get("key", "")).startswith(CACHE_PREFIX) and cache.get("ref") == MAIN_REF


def stale_cache_ids(
    caches: list[dict[str, Any]],
    size_limit_bytes: int = NAMESPACE_SIZE_LIMIT_BYTES,
    dependency_hash: str = "",
) -> list[int]:
    """Keep current dependencies and the latest run per stable cache profile."""
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for cache in caches:
        key = str(cache.get("key", ""))
        if not key.startswith(CACHE_PREFIX) or cache.get("ref") != MAIN_REF:
            continue
        groups[cache_group(key)].append(cache)

    stale: set[int] = set()
    retained: list[dict[str, Any]] = []
    for group, entries in groups.items():
        if dependency_hash:
            obsolete = [
                cache
                for cache in entries
                if f"-{dependency_hash}" not in str(cache.get("key", ""))
            ]
            stale.update(int(cache["id"]) for cache in obsolete)
            entries = [cache for cache in entries if cache not in obsolete]

        # A build key's final component is github.run_number. Restore prefixes
        # never cross its dependency/toolchain/profile identity, so older run
        # numbers for this same identity cannot help a later job.
        if not group.startswith("module-"):
            newest_by_profile: dict[str, dict[str, Any]] = {}
            for cache in entries:
                key = str(cache.get("key", ""))
                profile = key.rsplit("-", maxsplit=1)[0]
                current = newest_by_profile.get(profile)
                if current is None or _rank(cache) > _rank(current):
                    if current is not None:
                        stale.add(int(current["id"]))
                    newest_by_profile[profile] = cache
                else:
                    stale.add(int(cache["id"]))
            entries = list(newest_by_profile.values())

        entries.sort(key=_rank, reverse=True)
        keep = RETENTION_LIMITS.get(group, 2)
        retained.extend(entries[:keep])
        stale.update(int(cache["id"]) for cache in entries[keep:])

    # Protect exact dependency caches; they are portable and avoid redownloading
    # modules. Build archives are then retained newest-first across profiles.
    retained.sort(
        key=lambda cache: (
            str(cache.get("key", "")).startswith(f"{CACHE_PREFIX}module-"),
            _rank(cache),
        ),
        reverse=True,
    )
    kept_bytes = 0
    for cache in retained:
        size = int(cache.get("size_in_bytes", 0))
        if kept_bytes + size <= size_limit_bytes:
            kept_bytes += size
        else:
            stale.add(int(cache["id"]))
    return sorted(stale)


def _profile_build_size(
    caches: list[dict[str, Any]], dependency_hash: str, group: str, slot: str
) -> int:
    candidates: list[dict[str, Any]] = []
    for cache in caches:
        if not is_managed_main_cache(cache) or cache_group(str(cache.get("key", ""))) != group:
            continue
        key = str(cache.get("key", ""))
        suffix = key.rsplit("-", maxsplit=1)[-1]
        if not suffix.isdecimal() or f"-{dependency_hash}-" not in key:
            continue
        prefix, _, after_dependency = key.rpartition(f"-{dependency_hash}-")
        if group == "race":
            slot_matches = prefix.endswith(f"-{slot}")
        elif group == "e2e":
            slot_matches = after_dependency.rsplit("-", maxsplit=1)[0] == slot
        else:
            slot_matches = slot == "all"
        if slot_matches:
            candidates.append(cache)
    if not candidates:
        return 0
    return int(max(candidates, key=_rank).get("size_in_bytes", 0))


def _module_slot_present(
    caches: list[dict[str, Any]], dependency_hash: str, group: str, slot: str
) -> bool:
    for cache in caches:
        if not is_managed_main_cache(cache) or cache_group(str(cache.get("key", ""))) != f"module-{group}":
            continue
        key = str(cache.get("key", ""))
        if not key.endswith(f"-{dependency_hash}"):
            continue
        if group in ("race", "e2e"):
            if key[: -len(f"-{dependency_hash}")].endswith(f"-{slot}"):
                return True
        elif slot == "all":
            return True
    return False


def _profile_write_cost(
    caches: list[dict[str, Any]], dependency_hash: str, group: str, slot: str
) -> int:
    build_size = _profile_build_size(caches, dependency_hash, group, slot) or PROFILE_RESERVES[group]
    cost = build_size * (100 + BUILD_GENERATION_MARGIN_PERCENT) // 100
    if not _module_slot_present(caches, dependency_hash, group, slot):
        cost += MODULE_PROFILE_RESERVES[group]
    return cost


def expected_generation_bytes(
    caches: list[dict[str, Any]],
    dependency_hash: str,
    required_profiles: dict[str, set[str]] | None = None,
) -> int:
    """Estimate every planned writer, filling missing slots with cold-size reserves."""
    if required_profiles is None:
        return COLD_GENERATION_RESERVE_BYTES
    return sum(
        _profile_write_cost(caches, dependency_hash, group, slot)
        for group, slots in required_profiles.items()
        for slot in slots
    )


def admit_cache_profiles(
    caches: list[dict[str, Any]],
    dependency_hash: str,
    required_profiles: dict[str, set[str]] | None,
    available_bytes: int,
    run_number: int,
) -> set[str]:
    """Select save tickets that fit and rotate priority so large profiles make progress."""
    if required_profiles is None or available_bytes <= 0:
        return set()

    tickets = [
        (f"{group}:{slot}", _profile_write_cost(caches, dependency_hash, group, slot))
        for group, slots in required_profiles.items()
        for slot in slots
    ]
    tickets.sort(key=lambda ticket: ticket[0])
    if not tickets:
        return set()

    offset = run_number % len(tickets)
    ordered = tickets[offset:] + tickets[:offset]
    selected: set[str] = set()
    remaining = available_bytes
    for ticket, cost in ordered:
        if cost <= remaining:
            selected.add(ticket)
            remaining -= cost
    return selected


def required_profiles_from_env() -> dict[str, set[str]] | None:
    """Read main-run matrix outputs so missing writer profiles get cold reserves."""
    try:
        test_matrix = json.loads(os.environ["GO_TEST_MATRIX"])
        e2e_matrix = json.loads(os.environ["GO_E2E_MATRIX"])
        profiles = {
            "race": {str(item["id"]) for item in test_matrix["include"]},
            "e2e": {
                str(item["shard"])
                for item in e2e_matrix["include"]
                if item.get("needs_go") is True
            },
            "mysql": {"all"} if os.environ.get("GO_RUN_MYSQL_CONTRACT") == "true" else set(),
            "browser": {"all"} if os.environ.get("GO_RUN_BROWSER_S3_302") == "true" else set(),
        }
        return profiles
    except (KeyError, TypeError, ValueError):
        return None


def _api_json(url: str, token: str) -> tuple[dict[str, Any], dict[str, str]]:
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        data = json.loads(response.read())
        headers = {name.lower(): value for name, value in response.headers.items()}
    return data, headers


def list_caches(api_root: str, repository: str, token: str) -> list[dict[str, Any]]:
    """List every repository cache because the quota is shared across refs."""
    caches: list[dict[str, Any]] = []
    page = 1
    while True:
        query = urllib.parse.urlencode({"per_page": 100, "page": page})
        url = f"{api_root.rstrip('/')}/repos/{repository}/actions/caches?{query}"
        result, _ = _api_json(url, token)
        page_caches = result.get("actions_caches", [])
        caches.extend(page_caches)
        if len(page_caches) < 100:
            return caches
        page += 1


def delete_cache(api_root: str, repository: str, token: str, cache_id: int) -> None:
    """Delete one cache entry by ID."""
    url = f"{api_root.rstrip('/')}/repos/{repository}/actions/caches/{cache_id}"
    request = urllib.request.Request(
        url,
        method="DELETE",
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30):
            pass
    except urllib.error.HTTPError as error:
        # Concurrent cleanup or expiration may already have removed the entry.
        if error.code != 404:
            raise


def _write_output(allowed_profiles: set[str]) -> None:
    output_path = os.environ.get("GITHUB_OUTPUT")
    if output_path:
        with open(output_path, "a", encoding="utf-8") as output:
            output.write(f"go_cache_profiles={json.dumps(sorted(allowed_profiles))}\n")


def _preflight(
    api_root: str,
    repository: str,
    token: str,
    dependency_hash: str = "",
    required_profiles: dict[str, set[str]] | None = None,
    run_number: int = 0,
) -> tuple[set[str], int, int, int, int]:
    caches = list_caches(api_root, repository, token)
    legacy = [
        cache
        for cache in caches
        if cache.get("ref") == MAIN_REF
        and str(cache.get("key", "")).startswith(LEGACY_PREFIXES)
    ]
    for cache in legacy:
        delete_cache(api_root, repository, token, int(cache["id"]))

    # Re-read after legacy retirement; also account for other cache writers.
    caches = list_caches(api_root, repository, token)
    managed = [cache for cache in caches if is_managed_main_cache(cache)]
    stale = stale_cache_ids(caches, dependency_hash=dependency_hash)
    # Build archive sizes forecast the next source generation even when the
    # namespace cap prunes one of those archives. Pruned module archives are
    # excluded because they must be downloaded and saved again on this run.
    estimate_caches = list(caches)
    for cache_id in stale:
        delete_cache(api_root, repository, token, cache_id)
    if stale:
        stale_set = set(stale)
        managed = [cache for cache in managed if int(cache["id"]) not in stale_set]
        caches = [cache for cache in caches if int(cache.get("id", 0)) not in stale_set]
        estimate_caches = [
            cache
            for cache in estimate_caches
            if int(cache.get("id", 0)) not in stale_set
            or not str(cache.get("key", "")).startswith(f"{CACHE_PREFIX}module-")
        ]

    # Caches outside our main-branch namespace use the same repository budget
    # but are never deleted here.
    other_size = sum(
        int(cache.get("size_in_bytes", 0))
        for cache in caches
        if not is_managed_main_cache(cache)
    )
    managed_size = sum(int(cache.get("size_in_bytes", 0)) for cache in managed)
    available_for_writes = ADMISSION_BUDGET_BYTES - SAFETY_MARGIN_BYTES - other_size - managed_size
    allowed_profiles = admit_cache_profiles(
        estimate_caches, dependency_hash, required_profiles, available_for_writes, run_number
    )
    expected = expected_generation_bytes(estimate_caches, dependency_hash, required_profiles)
    return allowed_profiles, len(legacy), len(stale), other_size, expected


def main() -> int:
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    token = os.environ.get("GH_TOKEN", "")
    api_root = os.environ.get("GITHUB_API_URL", "https://api.github.com")
    dependency_hash = os.environ.get("GO_DEPENDENCY_HASH", "")
    required_profiles = required_profiles_from_env()
    try:
        run_number = int(os.environ.get("GITHUB_RUN_NUMBER", "0"))
    except ValueError:
        run_number = 0
    if not repository or not token:
        print("Go cache admission denied: GITHUB_REPOSITORY and GH_TOKEN are required", file=sys.stderr)
        _write_output(set())
        return 0

    try:
        allowed_profiles, retired, pruned, other_size, expected = _preflight(
            api_root, repository, token, dependency_hash, required_profiles, run_number
        )
    except Exception as error:  # Cache maintenance is optional; tests must still run.
        print(f"Go cache admission denied after cleanup error: {error}", file=sys.stderr)
        _write_output(set())
        return 0

    _write_output(allowed_profiles)
    status = f"admitted {len(allowed_profiles)} profiles" if allowed_profiles else "denied all profiles to preserve cache quota headroom"
    print(
        f"Go cache saves {status}; retired {retired} legacy entries, pruned {pruned} old entries, "
        f"other refs/namespaces use {other_size} bytes, all-profile estimate {expected} bytes"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
