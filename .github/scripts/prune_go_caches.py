#!/usr/bin/env python3
"""Keep the main branch's Rokuban Go build cache bounded."""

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
RETENTION_LIMITS = {
    # GOCACHE is split by workload. These bounds retain about two generations
    # for the current shard counts while remaining bounded after repartitioning.
    "race": 6,
    "e2e": 6,
    "conformance": 6,
    "module": 2,
    "mysql": 2,
    "s3": 2,
    "browser": 2,
}


def cache_group(key: str) -> str:
    """Return the first cache lane after the dedicated Rokuban namespace."""
    return key[len(CACHE_PREFIX) :].split("-", maxsplit=1)[0]


def _rank(cache: dict[str, Any]) -> tuple[int, str, int]:
    """Prefer newer build generations, then newer cache archives."""
    key = str(cache.get("key", ""))
    suffix = key.rsplit("-", maxsplit=1)[-1]
    generation = int(suffix) if suffix.isdecimal() else 0
    return generation, str(cache.get("created_at", "")), int(cache.get("id", 0))


def stale_cache_ids(caches: list[dict[str, Any]]) -> list[int]:
    """Return old main-branch cache IDs, limited to this workflow's namespace."""
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for cache in caches:
        key = str(cache.get("key", ""))
        if not key.startswith(CACHE_PREFIX) or cache.get("ref") != MAIN_REF:
            continue
        groups[cache_group(key)].append(cache)

    stale: list[int] = []
    for group, entries in groups.items():
        entries.sort(key=_rank, reverse=True)
        for cache in entries[RETENTION_LIMITS.get(group, 2) :]:
            stale.append(int(cache["id"]))
    return stale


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


def list_main_caches(api_root: str, repository: str, token: str) -> list[dict[str, Any]]:
    """List main branch caches with the Actions cache API's pagination."""
    caches: list[dict[str, Any]] = []
    page = 1
    while True:
        query = urllib.parse.urlencode(
            {"ref": MAIN_REF, "per_page": 100, "page": page}
        )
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
        # Concurrent main runs may prune the same stale cache. A cache already
        # removed by the other run is the desired final state.
        if error.code != 404:
            raise


def main() -> int:
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    token = os.environ.get("GH_TOKEN", "")
    api_root = os.environ.get("GITHUB_API_URL", "https://api.github.com")
    if not repository or not token:
        print("GITHUB_REPOSITORY and GH_TOKEN are required", file=sys.stderr)
        return 2

    caches = list_main_caches(api_root, repository, token)
    stale_ids = stale_cache_ids(caches)
    for cache_id in stale_ids:
        delete_cache(api_root, repository, token, cache_id)
    print(f"Pruned {len(stale_ids)} old Rokuban Go cache entries")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
