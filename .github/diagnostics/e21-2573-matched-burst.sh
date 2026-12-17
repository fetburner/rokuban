
# E21-2 matched queue arrivals. Reuse 6.3 helpers and local-mount oracles.
plan "B.1" "B.2"
if [ "$E2E_OVERLAY" != e2e-two-stores ]; then
  fail "B.1" "wrong overlay"; fail "B.2" "wrong overlay"; exit 0
fi
suspend_all_cronjobs || { fail "B.1" "cannot suspend CronJobs"; fail "B.2" "not run"; exit 0; }
if ! k get cronjobs -o json | python3 -c '
import json,sys
items=json.load(sys.stdin)["items"]
unexpected=[item["metadata"]["name"] for item in items if item["spec"].get("suspend") is not True]
if not items or unexpected:
    raise SystemExit(f"expected nonempty suspended fixtures; unsuspended={unexpected!r}")
'; then
  fail "B.1" "cannot prove CronJobs are suspended"; fail "B.2" "not run"; exit 0
fi
target="$E2E_STORE_B"
queue="transfer_$target"
sj="$(scaledjob_for_queue "$queue")"
if discovery_is_unusable "$sj" || [ -z "$sj" ] ||
   [ "$(k get scaledjob "$sj" -o jsonpath='{.spec.maxReplicaCount} {.spec.pollingInterval}')" != "1 10" ]; then
  fail "B.1" "missing destination ScaledJob or its expected maxReplicaCount=1/pollingInterval=10s"; fail "B.2" "not run"; exit 0
fi

d="$(mktemp -d)" || exit 1
trap 'cleanup; rm -rf -- "$d"' EXIT

stamp() { python3 -c 'import time; print(time.monotonic_ns())'; }
event() {
  python3 - "$@" <<'PY'
import datetime, json, sys, time
point, group, *details = sys.argv[1:]
print("E21_BURST " + json.dumps(dict(point=point, group=group,
      mono_ns=time.monotonic_ns(), wall_utc=datetime.datetime.now(datetime.timezone.utc).isoformat(),
      details=details)), flush=True)
PY
}

# The production seed job generates the source bytes once. Clone only fixture files
# through an isolated read/write seed Job, leaving app code, policy and manifests alone.
basepath="sites/${E2E_SITE_A}/e2e/e21-match-$run_id"
canonical="$basepath-canonical.bin"
seed="$(seed_original "$E2E_STORE_A" "$canonical" text matched)" || { fail "B.1" "cannot seed payload"; fail "B.2" "not run"; exit 0; }
size="${seed%% *}"
sha="${seed#* }"
if [ "$size" != "1398104" ]; then
  fail "B.1" "unexpected reference payload size: $size"; fail "B.2" "not run"; exit 0
fi
python3 - "$E2E_DIR/cluster/store-original-seed-job.yaml" "$d/clone.yaml" "$basepath" "$canonical" "$sha" "$size" <<'PY'
import pathlib, sys
src,dst,base,canonical,digest,size=sys.argv[1:]
text=pathlib.Path(src).read_text()
old="                head -c 1048576 /dev/urandom | base64 | tr -d '\\n' > \"$out\""
assert text.count(old)==1
code=[
  f'cp "$root/{canonical}" "$out"',
  "for index in 1 2 3 4 5 6; do",
  f'  file="$root/{base}-item-$index.bin"',
  '  cp "$out" "$file"',
  f'  test "$(wc -c < "$file" | tr -d \'[:space:]\')" = "{size}"',
  f'  test "$(sha256sum "$file" | cut -d \' \' -f1)" = "{digest}"',
  '  printf \'CLONE_OK=%s\\n\' "$index"',
  "done",
]
pathlib.Path(dst).write_text(text.replace(old,"\n".join("                "+line for line in code),1))
PY
clonejob="e21-06-clone-$run_id"
if ! apply_template "$d/clone.yaml" \
    -e "s|__JOB__|$clonejob|g" -e "s|__PVC__|$(store_pvc "$E2E_STORE_A")|g" \
    -e "s|__ROOT__|$(store_root "$E2E_STORE_A")|g" -e "s|__REL_PATH__|$basepath-temp.bin|g" \
    -e 's|__KIND__|text|g' || ! wait_job_done "$clonejob" 180; then
  fail "B.1" "cannot clone matched payload"; fail "B.2" "not run"; exit 0
fi
if [ "$(k logs "job/$clonejob" | grep -c '^CLONE_OK=')" != 6 ]; then
  fail "B.1" "could not verify six identical payload clones"; fail "B.2" "not run"; exit 0
fi
base_event="$(rand_event_id)"
event setup "all" "$size" "$sha" "$queue" "1" "10"

# Restrict reads to the expected row identities. Unknown read failure is not zero.
# Exact active state is for expected destination, and pending count only covers
# this cohort's jobs in the destination physical queue. Unknown other jobs are
# observed separately so they cannot supply the burst proof.
snapshot() {
  local ids="$1"
  psql_q "WITH wanted(id) AS (SELECT unnest(ARRAY[$ids]::bigint[])),
    jobs AS (SELECT id, state, attempt, args, created_at, attempted_at, finalized_at,
                    scheduled_at, coalesce(cardinality(errors),0) AS errors,
                    args->>'media_asset_id' AS asset
             FROM river_job WHERE queue='$queue' AND kind='storage_transfer' AND args->>'store'='$target')
    SELECT jsonb_build_object(
      'active', coalesce((SELECT jsonb_agg(c.media_asset_id ORDER BY c.media_asset_id) FROM media_asset_copies c JOIN wanted w ON w.id=c.media_asset_id WHERE c.store='$target' AND c.state='active'),'[]'::jsonb),
      'jobs', coalesce((SELECT jsonb_agg(to_jsonb(j) - 'args' ORDER BY j.id) FROM jobs j JOIN wanted w ON j.asset=w.id::text),'[]'::jsonb),
      'queued', (SELECT count(*) FROM jobs j JOIN wanted w ON j.asset=w.id::text
                  WHERE j.state='available' OR j.state IN ('retryable','scheduled') AND j.scheduled_at<=now()),
      'other_nonterminal', (SELECT count(*) FROM river_job j WHERE j.queue='$queue'
          AND j.state IN ('available','pending','running','retryable','scheduled') AND
          (j.kind<>'storage_transfer' OR j.args->>'store' IS DISTINCT FROM '$target' OR
           NOT EXISTS (SELECT 1 FROM wanted w WHERE w.id::text=j.args->>'media_asset_id'))))"
}

idle_now() {
  local rows active
  rows="$(psql_scalar "SELECT count(*) FROM river_job WHERE
    (queue='$queue' OR kind='storage_transfer_reconcile')
    AND state IN ('available','pending','running','retryable','scheduled')")" || return 1
  [ "$rows" = 0 ] || return 1
  active="$(k get jobs -l "scaledjob.keda.sh/name=$sj" -o jsonpath='{.items[?(@.status.active)].metadata.name}')" || return 1
  [ -z "$active" ]
}

observe() {
  local cohort="$1" ids="$2" first="$3" snapshot_result now all
  while :; do
    now="$(stamp)"
    [ "$(( now - first ))" -lt 90000000000 ] || return 2
    if snapshot_result="$(snapshot "$ids")" && [ -n "$snapshot_result" ]; then
      event snapshot "$cohort" "$snapshot_result"
      if python3 - "$ids" "$snapshot_result" <<'PY'
import json,sys
ids=[int(x) for x in sys.argv[1].split(",")]
data=json.loads(sys.argv[2])
if data["other_nonterminal"]:
    raise SystemExit(3)
if any(x["state"] in ("cancelled","discarded") for x in data["jobs"]):
    raise SystemExit(4)
jobs={i:[x for x in data["jobs"] if x["asset"]==str(i)] for i in ids}
assert len(data["active"])==len(set(data["active"]))
if any(len(job)>1 for job in jobs.values()):
    raise SystemExit(5)
if sorted(data["active"])!=sorted(ids) or not all(len(job)==1 and job[0]["state"]=="completed" for job in jobs.values()):
    raise SystemExit(1)
PY
      then
        return 0
      else
        all=$?
        [ "$all" -eq 1 ] || return "$all"
      fi
    else
      event poll_unobservable "$cohort"
    fi
    sleep 1
  done
}

probe_group() {
  local cohort="$1"; shift
  local indices=("$@") assets=() csv idx rec asset rel state readout rc=0 first baseline result
  retry_until 90 "idle transfer queue and no active worker before $cohort" idle_now ||
    { event group_abort "$cohort" "not idle"; return 1; }
  for idx in "${indices[@]}"; do
    rel="$basepath-item-$idx.bin"
    [ "$(store_file_state "$E2E_STORE_A" "$rel")" = "PRESENT SIZE=$size SHA256=$sha" ] ||
      { event group_abort "$cohort" "source payload incorrect"; return 1; }
    rec="$(insert_recording "e21 2573 $cohort $idx $run_id" "$E2E_SITE_A" "now() - interval '3 days'" "$((base_event + idx))")" ||
      { event group_abort "$cohort" "recording setup"; return 1; }
    asset="$(insert_original "$rec" "$size" "$sha" "$E2E_STORE_A" "$rel")" ||
      { event group_abort "$cohort" "asset setup"; return 1; }
    assets+=("$asset")
    event fixture_item "$cohort" "$idx" "$rec" "$asset" "$rel"
  done
  csv="$(IFS=,; printf '%s' "${assets[*]}")"
  retry_until 90 "idle transfer queue immediately before $cohort" idle_now ||
    { event group_abort "$cohort" "batch start no longer idle"; return 1; }
  baseline="$(snapshot "$csv")" || return 1
  event prestart_snapshot "$cohort" "$baseline"
  python3 - "$baseline" <<'PY' || return 1
import json,sys
data=json.loads(sys.argv[1])
assert not any(data.values()), data
PY
  first="$(stamp)"
  observe "$cohort" "$csv" "$first" &
  local observer=$!
  event reconcile_request "$cohort" "$first" "$csv"
  if ! readout="$(tb_rokuban enqueue storage-transfer-reconcile)" ||
     ! printf '%s\n' "$readout" | grep -q '^inserted job "storage-transfer-reconcile"$'; then
    event group_abort "$cohort" "reconcile enqueue failed or coalesced" "$readout"
    kill "$observer" 2>/dev/null || true
    wait "$observer" || true
    return 1
  fi
  event reconcile_response "$cohort" "$readout"
  wait "$observer" || rc=$?
  event observer_exit "$cohort" "$rc"
  [ "$rc" -eq 0 ] || return 1
  wait_jobs_settled "$sj" 90 && store_job_evidence "$sj" "$E2E_STORE_B" || return 1
  # Verify each time observation afterwards without perturbing the polling during service.
  for idx in "${!assets[@]}"; do
    asset="${assets[idx]}"
    state="$(copy_state "$asset" "$E2E_STORE_A")"
    [ "$state" = active ] || { event verify_failed "$cohort" "$asset" "source not retained"; return 1; }
    rel="$(copy_rel "$asset" "$E2E_STORE_B")"
    [ -n "$rel" ] && [ "$(store_file_state "$E2E_STORE_B" "$rel")" = "PRESENT SIZE=$size SHA256=$sha" ] ||
      { event verify_failed "$cohort" "$asset" "destination bytes mismatch"; return 1; }
    event verified "$cohort" "$asset" "$size" "$sha"
  done
  result="$(snapshot "$csv")" || return 1
  event final_snapshot "$cohort" "$result"
}

for g in L1 burst L2 L3; do
  case "$g" in L1) indices=(1);; burst) indices=(2 3 4);; L2) indices=(5);; L3) indices=(6);; esac
  if ! probe_group "$g" "${indices[@]}"; then
    fail "B.1" "group $g did not verify within the bounded fixture; remaining groups not run"
    fail "B.2" "not evaluated because one group did not settle"
    exit 0
  fi
done
pass "B.1" "all six matched required copies verify with source overlap preserved"
pass "B.2" "all four groups settled; burst backlog evidence is checked by observer summary"
exit 0
