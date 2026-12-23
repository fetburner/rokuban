package convergenceprobe

import (
	"math"
	"math/rand/v2"
	"os"
	"slices"
	"testing"
)

// ScaledJob に渡す値を件数にする場合と推定仕事量にする場合を、1 秒刻みの模擬で比べる。
// Pod は 1 件だけ消化して終了し、起こす数は KEDA の accurate 戦略の式で決める。
// KEDA・k8s・ffmpeg は動かさない。Pod どうしの資源の奪い合いも入れない。

const (
	simPoll  = 30 // ScaledJob の pollingInterval（秒）
	simIdle  = 30 // --once-idle-timeout（秒）
	simSeeds = 20
)

type simItem struct {
	arrive, work, estimate, done int
	taken                        bool
}

type simPod struct {
	ready, end, item int // item は未取得なら -1
}

type simResult struct {
	p50, maxLatency, podSeconds, idleExits float64
}

// simulate は target が 0 なら件数を、正なら ceil(推定秒の合計 / target) を KEDA に渡す。
func simulate(items []simItem, maxReplicas, startup, target int) simResult {
	var pods []simPod
	var res simResult
	left := len(items)
	for now := 0; left > 0; now++ {
		alive := pods[:0]
		for _, p := range pods {
			if p.item < 0 && now >= p.ready {
				for i := range items {
					if !items[i].taken && items[i].arrive <= now {
						items[i].taken, p.item, p.end = true, i, now+items[i].work
						break
					}
				}
				if p.item < 0 && now >= p.ready+simIdle {
					res.idleExits++
					continue
				}
			}
			if p.item >= 0 && now >= p.end {
				items[p.item].done = now
				left--
				continue
			}
			alive = append(alive, p)
		}
		pods = alive
		res.podSeconds += float64(len(pods))
		if now%simPoll != 0 {
			continue
		}
		count, seconds, pending := 0, 0, 0
		for _, it := range items {
			if !it.taken && it.arrive <= now {
				count++
				seconds += it.estimate
			}
		}
		for _, p := range pods {
			if now < p.ready {
				pending++
			}
		}
		if target > 0 {
			count = int(math.Ceil(float64(seconds) / float64(target)))
		}
		scale := min(maxReplicas, count)
		create := scale - pending
		if scale+len(pods) > maxReplicas {
			create = maxReplicas - len(pods)
		}
		for range max(create, 0) {
			pods = append(pods, simPod{ready: now + startup, item: -1})
		}
	}
	latency := make([]int, len(items))
	for i, it := range items {
		latency[i] = it.done - it.arrive
	}
	slices.Sort(latency)
	res.p50 = float64(latency[len(latency)/2])
	res.maxLatency = float64(latency[len(latency)-1])
	return res
}

// simItems は 30 件を作る。8 割は処理 15 分、2 割は処理 90 分である。
func simItems(seed uint64, arrivals, estimate string) []simItem {
	r := rand.New(rand.NewPCG(seed, 1))
	items := make([]simItem, 30)
	at := 0
	for i := range items {
		work := 900
		if r.IntN(5) == 0 {
			work = 5400
		}
		items[i] = simItem{arrive: at, work: work, estimate: work}
		switch estimate {
		case "error-50pct":
			items[i].estimate = int(float64(work) * (0.5 + r.Float64()))
		case "unknown":
			items[i].estimate = 1800
		}
		switch arrivals {
		case "steady":
			at += 600
		case "waves":
			if i%10 == 9 {
				at += 4 * 3600
			}
		}
	}
	return items
}

func TestProbeScaling(t *testing.T) {
	if os.Getenv("ROKUBAN_PROBE_CONVERGENCE") == "" {
		t.Skip("set ROKUBAN_PROBE_CONVERGENCE=1 to run")
	}
	targets := []int{900, 1800, 3600, 10800}
	compared := map[int]int{}
	worse := map[int]int{}
	better := map[int]int{}
	worstRatio := map[int]float64{}
	for _, arrivals := range []string{"burst", "waves", "steady"} {
		for _, maxReplicas := range []int{1, 2, 4} {
			for _, estimate := range []string{"exact", "error-50pct", "unknown"} {
				for _, startup := range []int{10, 120} {
					var count simResult
					for _, target := range append([]int{0}, targets...) {
						var sum simResult
						for seed := range uint64(simSeeds) {
							one := simulate(simItems(seed, arrivals, estimate), maxReplicas, startup, target)
							sum.p50 += one.p50 / simSeeds
							sum.maxLatency += one.maxLatency / simSeeds
							sum.podSeconds += one.podSeconds / simSeeds
							sum.idleExits += one.idleExits / simSeeds
						}
						t.Logf("PROBE-SCALING arrivals=%s max=%d estimate=%s startup_s=%d target_s=%d "+
							"p50_min=%.1f max_min=%.1f pod_hours=%.2f idle_exits=%.1f", arrivals, maxReplicas, estimate,
							startup, target, sum.p50/60, sum.maxLatency/60, sum.podSeconds/3600, sum.idleExits)
						if target == 0 {
							count = sum
							continue
						}
						compared[target]++
						ratio := sum.maxLatency / count.maxLatency
						if ratio > 1.001 {
							worse[target]++
						}
						if ratio < 0.999 {
							better[target]++
						}
						worstRatio[target] = max(worstRatio[target], ratio)
					}
				}
			}
		}
	}
	for _, target := range targets {
		t.Logf("PROBE-SCALING-SUMMARY target_s=%d scenarios=%d max_latency_worse=%d better=%d worst_ratio=%.2f",
			target, compared[target], worse[target], better[target], worstRatio[target])
	}
}
