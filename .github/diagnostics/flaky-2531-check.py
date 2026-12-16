from pathlib import Path
import json
import sys

lines = Path(sys.argv[1]).read_text().splitlines()
trace_line, = [l for l in lines if "PROBE2531 request/response trace: " in l]
trace = json.loads(trace_line.split("PROBE2531 request/response trace: ", 1)[1])
failures = [l for l in lines if "NG:" in l]
line, = failures
prefix = "⑪ 原本のみの回で再生位置が進まない ("
assert prefix in line, line
snapshot = json.loads(line.split(prefix, 1)[1].removesuffix(")"))
assert snapshot["path"] == "/recordings/3" and snapshot["fullscreen"] is True, snapshot
v = snapshot["video"]
assert set(v) == {"paused", "currentTime", "readyState", "networkState", "errorCode", "buffered"}, v
assert v["paused"] is False and v["currentTime"] > 0.5 and v["errorCode"] is None and v["buffered"], v
requests = trace["probeRequests"]
old, = [r for r in requests if r["pagePath"] == "/recordings/2" and r["method"] == "GET" and r["range"]]
assert old["range"] == "bytes=0-0", old
expected = sum(1 for r in requests if r["pagePath"] == "/recordings/3" and r["method"] == "GET" and r["range"])
assert expected > 0, trace
assert trace["probeTsResponses"] == expected + 1, trace
assert snapshot["originalTsRangeResponses"] == expected, (snapshot, trace)
print(f"Verified native playback snapshot, {expected} post-handoff Range response(s), pre-handoff 206 excluded.")
