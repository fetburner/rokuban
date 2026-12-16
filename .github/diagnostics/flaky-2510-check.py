from pathlib import Path
import json
import sys
stock=Path(sys.argv[1]).read_text().splitlines()
forced=Path(sys.argv[2]).read_text().splitlines()
assert any("=== B1 " in l for l in stock)
assert any("| live.mjs | PASS |" in l for l in stock)
assert not any("B1 診断: " in l for l in stock)
assert sum("PROBE2510 held second B1 response before headers" in l for l in forced)==1
failure, = [l for l in forced if "NG:" in l]
assert "B1 中継の応答が終わっても（completed）エラー表示が出ない" in failure
report, = [l for l in forced if "B1 診断: " in l]
result=json.loads(report.split("B1 診断: ",1)[1])
assert result["waitError"]=="TimeoutError", result
assert 89_500 <= result["waitedMs"] <= 92_000, result
assert result["waitedMs"] <= result["snapshotByMs"] <= result["waitedMs"]+1500, result
assert result["relay"]=={"started":2,"closed":1,"flushed":1}, result
video=result["video"]
assert video["state"] in {"present","missing"}, video
if video["state"]=="present":
    assert set(video)=={"state","currentTime","duration","paused","readyState","ended","networkState","errorCode"}, video
assert any("| live.mjs | FAIL (1) |" in l for l in forced)
print("B1 deadline evidence verified: primary flushed, retry open at deadline, assertion remains NG.")
