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
# Repository cache storage is 10 GB. Keep a margin for caches saved by unrelated
# workflows while reserving a measured upper estimate for one Go-cache generation.
# The Actions API is a snapshot, not a lock: unrelated workflows may change usage
# after this decision, so save failures remain optional and cache-only.
CACHE_QUOTA_BYTES = 10_000_000_000
SAFETY_MARGIN_BYTES = 256 * 1024**2
EXPECTED_GENERATION_BYTES = 7 * 1024**3 // 4
NAMESPACE_SIZE_LIMIT_BYTES = 2 * 1024**3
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


def stale_cache_ids(caches: list[dict[str, Any]]) -> list[int]:
    """Return old main-branch IDs beyond the per-lane or namespace size limits."""
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for cache in caches:
        key = str(cache.get("key", ""))
        if not key.startswith(CACHE_PREFIX) or cache.get("ref") != MAIN_REF:
            continue
        groups[cache_group(key)].append(cache)

    stale: set[int] = set()
    retained: list[dict[str, Any]] = []
    for group, entries in groups.items():
        entries.sort(key=_rank, reverse=True)
        keep = RETENTION_LIMITS.get(group, 2)
        retained.extend(entries[:keep])
        stale.update(int(cache["id"]) for cache in entries[keep:])

    # Run-number ranking remains effective when earlier runs finish saving later.
    # A byte limit bounds archives even if keys change across dependencies/toolchains.
    retained.sort(key=_rank, reverse=True)
    kept_bytes = 0
    for cache in retained:
        size = int(cache.get("size_in_bytes", 0))
        if kept_bytes + size <= NAMESPACE_SIZE_LIMIT_BYTES:
            kept_bytes += size
        else:
            stale.add(int(cache["id"]))
    return sorted(stale)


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


def _write_output(allowed: bool) -> None:
    output_path = os.environ.get("GITHUB_OUTPUT")
    if output_path:
        with open(output_path, "a", encoding="utf-8") as output:
            output.write(f"go_cache_saves_allowed={'true' if allowed else 'false'}\n")


def _preflight(
    api_root: str, repository: str, token: str
) -> tuple[bool, int, int, int]:
    caches = list_caches(api_root, repository, token)
    legacy = [
        cache
        for cache in caches
        if cache.get("ref") == MAIN_REF
        and str(cache.get("key", "")).startswith(LEGACY_PREFIXES)
    ]
    for cache in legacy:
        delete_cache(api_root, repository, token, int(cache["id"]))

    # Re-read after legacy retirement; this also accounts for other active cache
    # writers before admitting any new immutable generation.
    caches = list_caches(api_root, repository, token)
    managed = [cache for cache in caches if is_managed_main_cache(cache)]
    stale = stale_cache_ids(caches)
    for cache_id in stale:
        delete_cache(api_root, repository, token, cache_id)
    if stale:
        stale_set = set(stale)
        managed = [cache for cache in managed if int(cache["id"]) not in stale_set]

    # Main-branch caches outside our namespace, plus all caches on other refs,
    # consume the shared repository quota and are deliberately never deleted.
    other_size = sum(
        int(cache.get("size_in_bytes", 0))
        for cache in caches
        if not is_managed_main_cache(cache) and int(cache.get("id", 0)) not in set(stale)
    )
    managed_size = sum(int(cache.get("size_in_bytes", 0)) for cache in managed)
    available_for_namespace = min(
        NAMESPACE_SIZE_LIMIT_BYTES,
        CACHE_QUOTA_BYTES - SAFETY_MARGIN_BYTES - other_size,
    )
    allowed = (
        available_for_namespace >= EXPECTED_GENERATION_BYTES
        and managed_size + EXPECTED_GENERATION_BYTES <= available_for_namespace
    )
    return allowed, len(legacy), len(stale), other_size


def main() -> int:
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    token = os.environ.get("GH_TOKEN", "")
    api_root = os.environ.get("GITHUB_API_URL", "https://api.github.com")
    if not repository or not token:
        print("Go cache admission denied: GITHUB_REPOSITORY and GH_TOKEN are required", file=sys.stderr)
        _write_output(False)
        return 0

    try:
        allowed, retired, pruned, other_size = _preflight(api_root, repository, token)
    except Exception as error:  # Cache maintenance is optional; tests must still run.
        print(f"Go cache admission denied after cleanup error: {error}", file=sys.stderr)
        _write_output(False)
        return 0

    _write_output(allowed)
    status = "admitted" if allowed else "denied to preserve cache quota headroom"
    print(
        f"Go cache saves {status}; retired {retired} legacy entries, pruned {pruned} old entries, "
        f"other refs/namespaces use {other_size} bytes"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
