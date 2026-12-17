from pathlib import Path

p = Path("deploy/k8s/e2e/checks/06-two-stores.sh")
original = p.read_text()

def exactly_one(body, old, new):
    if body.count(old) != 1:
        raise SystemExit(f"expected a unique unchanged upstream anchor: {old!r}")
    return body.replace(old, new, 1)

def block(label):
    a = original.index(f"# ---- {label}")
    b = original.find("# ---- ", a + 1)
    return original[a:] if b < 0 else original[a:b]

head = original[:original.index("# ---- 6.1 14 本")]
head = exactly_one(head, 'plan "6.1" "6.2" "6.3" "6.4" "6.5" "6.6" "6.7" "6.8"', 'plan "6.3" "6.8"')
head = exactly_one(head, 'for id in 6.1 6.2 6.3 6.4 6.5 6.6 6.7 6.8;', 'for id in 6.3 6.8;')
seed = original[original.index('# 測定の間 CronJob を止める'):original.index("# ---- 6.3 転送（実物）")]
seed = seed[:seed.index('if enc_seed=')]
mount_facts = "\n".join(l for l in block("6.4 ingest").splitlines() if l.startswith(("want_claims=", "want_mounts=")))
assert len(mount_facts.splitlines()) == 2

observer = r"""
e21_event() {
  python3 - "$@" <<'PY'
import datetime, json, sys, time
phase, observation, identifier, *extra = sys.argv[1:]
ns = time.monotonic_ns()
print("E21_EVENT " + json.dumps(dict(phase=phase, point=observation, key=identifier,
      mono_ns=ns, wall_utc=datetime.datetime.now(datetime.timezone.utc).isoformat(), details=extra)), flush=True)
PY
}

e21_river() {
  local phase="$1" id="$2" queue="$3" kind="$4" arg="$5" value="$6" rows
  if rows="$(psql_q "SELECT jsonb_build_object(
    'id', id, 'state', state, 'attempt', attempt, 'created_at', created_at,
    'attempted_at', attempted_at, 'finalized_at', finalized_at,
    'errors', COALESCE(cardinality(errors), 0)) FROM river_job
    WHERE queue = '${queue}' AND kind = '${kind}' AND args->>'${arg}' = '${value}' ORDER BY id")"; then
    if [ -n "$rows" ]; then
      while IFS= read -r row; do
        e21_event "$phase" correlated_river_job "$id" "$row"
      done <<< "$rows"
    else
      e21_event "$phase" correlated_river_job_unobserved "$id"
    fi
  else
    e21_event "$phase" correlated_river_query_failed "$id"
  fi
}
"""

xfer = block("6.3 転送（実物）")
xfer = exactly_one(xfer, '  if ! tb_rokuban enqueue storage-transfer-reconcile',
  '  e21_event required_copy reconcile_request "$asset_old" "$old_size" "$E2E_STORE_A" "$E2E_STORE_B"\n  if ! tb_rokuban enqueue storage-transfer-reconcile')
xfer = exactly_one(xfer, '  copy_takamatsu_active()',
  '  e21_event required_copy reconcile_response "$asset_old"\n  copy_takamatsu_active()')
xfer = exactly_one(xfer, '    # コピーが active になっても',
  '    e21_event required_copy destination_active_observed "$asset_old" "$E2E_STORE_B"\n    # コピーが active になっても')
xfer = exactly_one(xfer, '    xfer_ok=1',
  '    xfer_ok=1\n    e21_event required_copy verified "$asset_old" "$old_size" "$old_sha"\n'
  '    e21_river required_copy "$asset_old" "transfer_${E2E_STORE_B}" storage_transfer media_asset_id "$asset_old"')

ingest = block("6.8 ingest（実物）")
ingest = exactly_one(ingest, '  if ! out="$(k exec -i', 
  '  e21_event ingest finished_injection_request "$pid" "$size"\n  if ! out="$(k exec -i')
ingest = exactly_one(ingest, '  # watcher の sweep（level-triggered の真実）を促す。',
  '''  mock_finished="$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("recording",{}).get("endTime",""))')"
  e21_event ingest finished_injection_response "$rec_mirakc" "$pid" "$mock_finished"
  # watcher の sweep（level-triggered の真実）を促す。''')
ingest = exactly_one(ingest, '  if ! tb_rokuban enqueue record-sweep',
  '  e21_event ingest explicit_sweep_request "$rec_mirakc" "$E2E_SITE_B"\n  if ! tb_rokuban enqueue record-sweep')
ingest = exactly_one(ingest, '    log_step "record-sweep の投入に失敗（SSE の保存イベントに任せる）"\n  fi',
  '    log_step "record-sweep の投入に失敗（SSE の保存イベントに任せる）"\n'
  '    e21_event ingest explicit_sweep_enqueue_failed "$rec_mirakc"\n  else\n'
  '    e21_event ingest explicit_sweep_enqueue_returned "$rec_mirakc"\n  fi')
ingest = exactly_one(ingest, '  ing_rec="$(psql_scalar "SELECT recording_id',
  '  e21_event ingest first_record_link_observed "$rec_mirakc"\n  ing_rec="$(psql_scalar "SELECT recording_id')
ingest = exactly_one(ingest, '  copies="$(psql_q "SELECT store',
  '  e21_event ingest original_active_observed "$rec_mirakc" "$ing_rec" "$asset_id"\n  copies="$(psql_q "SELECT store')
ingest = exactly_one(ingest, '  ing_msg="録画 ${rec_mirakc}（recording',
  '  e21_event ingest verified "$rec_mirakc" "$ing_rec" "$asset_id" "$size" "$sha"\n'
  '  e21_river ingest "$rec_mirakc" "ingest_${E2E_SITE_B}" ingest record_id "$rec_mirakc"\n'
  '  ing_msg="録画 ${rec_mirakc}（recording')

p.write_text(head + observer + seed + xfer + mount_facts + "\n\n" + ingest)
