
import json, math, pathlib, statistics, sys
p=pathlib.Path(sys.argv[1])
events=[json.loads(x.removeprefix("E21_BURST ")) for x in p.read_text().splitlines() if x.startswith("E21_BURST ")]
out=pathlib.Path(sys.argv[2])
out.write_text("".join(json.dumps(x)+"\n" for x in events))
gate=20.0
cohorts=[]
failures=[]
for group,n in [("L1",1),("burst",3),("L2",1),("L3",1)]:
    ev=[x for x in events if x["group"]==group]
    items={int(x["details"][2]) for x in ev if x["point"]=="fixture_item"}
    origins=[x for x in ev if x["point"]=="reconcile_request"]
    observed={}
    depths=[]
    unknown=sum(x["point"]=="poll_unobservable" for x in ev)
    verified={int(x["details"][0]) for x in ev if x["point"]=="verified"}
    last=None
    if len(origins)==1:
        origin=int(origins[0]["details"][0])
        for x in ev:
            if x["point"]=="snapshot":
                s=json.loads(x["details"][0])
                depths.append(s["queued"])
                if s["other_nonterminal"]:
                    failures.append(group+" unrelated nonterminal job")
                seconds=(x["mono_ns"]-origin)/1e9
                for aid in s["active"]: observed.setdefault(aid,seconds)
            if x["point"]=="final_snapshot": last=json.loads(x["details"][0])
    times={a:observed[a] for a in sorted(items & observed.keys() & verified)}
    ended_cleanly=last is not None and len(last["jobs"])==n and {int(x["asset"]) for x in last["jobs"]}==items and all(x["state"]=="completed" and x["attempt"]==1 and x["errors"]==0 for x in last["jobs"])
    if len(items)!=n or len(times)!=n or not ended_cleanly or unknown:
        failures.append(group+" incomplete, failed, retried, or unobservable")
    if group=="burst" and max(depths,default=0)<2:
        failures.append("burst queue depth >=2 not actually observed")
    if group!="burst" and max(depths,default=0)>1:
        failures.append(group+" not a one-item observed workload")
    cohorts.append(dict(group=group, intended_n=n, observed_verified_n=len(times), unconfirmed=n-len(times), unknown_polls=unknown,
                        maximum_observed_queued=max(depths,default=None), gate_s=gate,
                        known_gate_misses=sum(x>gate for x in times.values()), active_readback_s=times,
                        last_jobs=None if last is None else last["jobs"]))
print(json.dumps(cohorts,indent=2))
for name, gs in [("serial low arrivals",[0,2,3]),("one common burst cohort",[1])]:
    vals=[x for i in gs for x in cohorts[i]["active_readback_s"].values()]
    if vals:
        print(f"{name}: n={len(vals)} item latencies min/median/max={min(vals):.3f}/{statistics.median(vals):.3f}/{max(vals):.3f}s; >{gate}s={sum(x>gate for x in vals)}; known n={len(vals)}")
if failures:
    print("PROBE_NOT_CLEAN", "; ".join(failures), file=sys.stderr)
    raise SystemExit(1)
