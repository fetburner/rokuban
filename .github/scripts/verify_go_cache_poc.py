"""Measure compilation plus zstd archive costs on the Actions runner; never reuse fixture outputs."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time

root = Path(os.environ["RUNNER_TEMP"]) / "go-cache-poc"
root.mkdir(exist_ok=True)
env = dict(os.environ, GOMODCACHE=str(root / "modules"))
results = {"revision": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
           "go": subprocess.check_output(["go", "version"], text=True).strip(), "workloads": []}

def run(args, env, quiet=True):
    start = time.monotonic()
    subprocess.run(args, env=env, check=True, stdout=subprocess.DEVNULL if quiet else None)
    return round(time.monotonic() - start, 3)

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

workloads = [
    ("mysql-race", ["go", "test", "-race", "-count=1", "-c", "-o", str(root / "mysql-bins") + "/",
       "./internal/mysqldb", "./internal/mysqltest", "./internal/store/mysqlstore", "./internal/notifier/mysqlsource"],
       ["go", "list", "-deps", "-test", "./internal/mysqldb", "./internal/mysqltest", "./internal/store/mysqlstore", "./internal/notifier/mysqlsource"]),
    ("s3-fixture", ["go", "build", "-tags", "s3conformance", "-o", str(root / "s3-fixture"), "./internal/streamer/conformance"],
       ["go", "list", "-deps", "-tags", "s3conformance", "./internal/streamer/conformance"]),
]
for name, build, download in workloads:
    cache = root / (name + "-cache")
    cache.mkdir()
    lane_env = dict(env, GOCACHE=str(cache))
    (root / "mysql-bins").mkdir(exist_ok=True)
    download_s = run(download, lane_env)
    # go list may compile a small amount of metadata; start the measured build empty.
    shutil.rmtree(cache)
    cache.mkdir()
    cold_s = run(build, lane_env)
    archive = root / (name + ".tar.zst")
    save_s = run(["tar", "-I", "zstd -T0", "-cf", str(archive), "-C", str(cache), "."], lane_env)
    raw_bytes = sum(p.stat().st_size for p in cache.rglob("*") if p.is_file())
    shutil.rmtree(cache)
    cache.mkdir()
    restore_s = run(["tar", "-I", "zstd -T0", "-xf", str(archive), "-C", str(cache)], lane_env)
    warm_s = run(build, lane_env)
    row = {"lane": name, "download_s": download_s, "cold_compile_s": cold_s, "archive_save_s": save_s,
           "archive_restore_s": restore_s, "restored_compile_s": warm_s,
           "raw_bytes": raw_bytes, "archive_bytes": archive.stat().st_size,
           "restored_total_including_save_s": round(restore_s + warm_s + save_s, 3)}
    results["workloads"].append(row)
    print(json.dumps(row), flush=True)

modules = root / "modules"
archive = root / "modules.tar.zst"
save_s = run(["tar", "-I", "zstd -T0", "-cf", str(archive), "-C", str(modules), "."], env)
restore_target = root / "modules-restored"
restore_target.mkdir()
restore_s = run(["tar", "-I", "zstd -T0", "-xf", str(archive), "-C", str(restore_target)], env)
results["modules"] = {"archive_bytes": archive.stat().st_size, "save_s": save_s, "restore_s": restore_s}
# Exercise Go's source invalidation through the real build cache. Binary output is never cached.
probe = root / "source-probe"
probe.mkdir()
(probe / "go.mod").write_text("module cacheprobe\n\ngo 1.27.1\n")
source = probe / "main.go"
old_cwd = Path.cwd()
os.chdir(probe)
try:
    probe_env = dict(env, GOCACHE=str(root / "s3-fixture-cache"))
    binary = probe / "probe"
    for generation in ("first", "second", "third"):
        source.write_text('package main\nfunc main() { println("' + generation + '") }\n')
        run(["go", "build", "-o", str(binary), "."], probe_env)
        value = subprocess.check_output([str(binary)], stderr=subprocess.STDOUT, text=True).strip()
        assert value == generation, (generation, value)
finally:
    os.chdir(old_cwd)
results["source_invalidation"] = "three successive source generations rebuilt; go.mod unchanged and no go.sum"
Path("go-cache-poc-results.json").write_text(json.dumps(results, indent=2) + "\n")
print(json.dumps(results, indent=2))
