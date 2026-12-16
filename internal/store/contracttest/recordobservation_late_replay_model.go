package contracttest

import (
	"fmt"
	"math/rand/v2"
	"testing"

	"github.com/fetburner/rokuban/internal/store"
)

var lateFailedReplaySeeds = []uint64{2566, 2662}

const lateFailedReplayStream uint64 = 0x45323037

type lateFailedReplayOp struct {
	recordID string
	status   string
}

type lateFailedReplayState struct {
	id         int64
	status     string
	superseded bool
}

// runLateFailedReplaySequence models a delayed replay of a failed recording after a successful
// retry has superseded it. Existing contract cases separately cover failed→success and terminal
// no-downgrade; this sequence checks that the old record_sync link cannot make historical failure
// live again or displace the successful winner. IDs and DB-clock timestamps are normalized away.
func runLateFailedReplaySequence(t *testing.T, newStore NewRecordObservationStore) {
	t.Helper()
	for _, seed := range lateFailedReplaySeeds {
		t.Run(fmt.Sprintf("seed=%d", seed), func(t *testing.T) {
			rng := rand.New(rand.NewPCG(seed, lateFailedReplayStream))
			extra := 2 + rng.IntN(3)
			ops := []lateFailedReplayOp{
				{recordID: "failed-attempt", status: store.RecordingStatusFailed},
				{recordID: "successful-retry", status: store.RecordingStatusFinished},
				// Keep this minimal discriminating pair fixed: the old failure is replayed after
				// supersession, then the winner is observed again and must remain the live event.
				{recordID: "failed-attempt", status: store.RecordingStatusFailed},
				{recordID: "successful-retry", status: store.RecordingStatusFinished},
			}
			for range extra {
				if rng.IntN(2) == 0 {
					ops = append(ops, lateFailedReplayOp{recordID: "failed-attempt", status: store.RecordingStatusFailed})
				} else {
					ops = append(ops, lateFailedReplayOp{recordID: "successful-retry", status: store.RecordingStatusFinished})
				}
			}

			f := newStore(t)
			ctx := t.Context()
			model := map[string]lateFailedReplayState{}
			for i, op := range ops {
				prefix := fmt.Sprintf("seed=%d step=%d/%d ops=%+v", seed, i+1, len(ops), ops[:i+1])
				t.Log(prefix)
				observation := f.NewObservation(op.recordID, op.status)
				result, err := f.Store.ProcessRecord(ctx, observation)
				if err != nil {
					t.Fatalf("%s: ProcessRecord(%s,%s): %v", prefix, op.recordID, op.status, err)
				}
				if result.RecordingID == nil || *result.RecordingID <= 0 {
					t.Fatalf("%s: ProcessRecord returned recordingID=%s, want positive ID", prefix, int64Text(result.RecordingID))
				}
				previous, seenBefore := model[op.recordID]
				if seenBefore && previous.id != *result.RecordingID {
					t.Fatalf("%s: record %q changed recording ID from %d to %d", prefix, op.recordID, previous.id, *result.RecordingID)
				}

				wantPreviousStatus := ""
				wantEnqueue := op.status == store.RecordingStatusFinished || op.status == store.RecordingStatusRecording
				wantPriority := 0
				if op.status == store.RecordingStatusFinished {
					wantPriority = store.IngestPriorityAfterFinish
				}
				if seenBefore {
					wantPreviousStatus = previous.status
				}
				if result.PreviousStatus != wantPreviousStatus || result.EnqueueIngest != wantEnqueue || result.IngestPriority != wantPriority ||
					result.FailedRecordingSkipped || result.FailedQualityEventAdded {
					t.Fatalf("%s: result = %+v, want PreviousStatus=%q EnqueueIngest=%t IngestPriority=%d",
						prefix, result, wantPreviousStatus, wantEnqueue, wantPriority)
				}

				// Independent oracle: attempts are named facts. A live success supersedes the
				// prior failure; later observations of either attempt update neither fact.
				if !seenBefore {
					if op.status == store.RecordingStatusFinished {
						for name, state := range model {
							if state.status == store.RecordingStatusFailed {
								state.superseded = true
								model[name] = state
							}
						}
					}
					model[op.recordID] = lateFailedReplayState{id: *result.RecordingID, status: op.status}
				}

				got := observedRecordings(t, f, observation)
				if len(got) != len(model) {
					t.Fatalf("%s: observed %d recordings = %s, want %d modeled attempts",
						prefix, len(got), describeRecordings(got), len(model))
				}
				seen := map[int64]bool{}
				var live, superseded int
				for name, want := range model {
					var actual *observedRecording
					for j := range got {
						if got[j].ID == want.id {
							actual = &got[j]
							break
						}
					}
					if actual == nil || actual.Status != want.status || actual.Superseded != want.superseded || actual.Deleted {
						t.Fatalf("%s: attempt %q = %+v, want id=%d status=%q superseded=%t deleted=false; all=%s",
							prefix, name, actual, want.id, want.status, want.superseded, describeRecordings(got))
					}
					seen[want.id] = true
					if actual.Superseded {
						superseded++
					} else {
						live++
					}
				}
				wantSuperseded := len(model) - 1
				if len(seen) != len(got) || live != 1 || superseded != wantSuperseded {
					t.Fatalf("%s: live=%d superseded=%d observed=%s, want one live row and %d superseded",
						prefix, live, superseded, describeRecordings(got), wantSuperseded)
				}
				for _, name := range []string{"failed-attempt", "successful-retry"} {
					want, exists := model[name]
					sync := recordSyncState(t, f, observation.Site, name)
					if sync.Found != exists || (exists && (sync.RecordingID == nil || *sync.RecordingID != want.id || sync.Status != want.status)) {
						t.Fatalf("%s: record_sync %q = %s, want found=%t, linked ID=%d and status=%q",
							prefix, name, describeSync(sync), exists, want.id, want.status)
					}
				}
			}
		})
	}
}
