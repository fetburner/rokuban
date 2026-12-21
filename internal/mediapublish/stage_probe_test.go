package mediapublish_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"testing"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/store"
)

// 公開の段階（予約・成果物・Put・公開の tx）の間で値を取り違えたときの結果を測る。
// 取り違えは今の API で書けてしまうので、型で塞ぐ価値があるかの判断材料にする。
// 結果は docs/storage/publish.md の「段階の間の値の受け渡し」に残す。
// 取り違えは実装の誤りでしか起きないので、既定では走らせない。
const stageProbeEnv = "ROKUBAN_PROBE_PUBLISH_STAGES"

type stageProbe struct {
	env         objectEnv
	recordingID int64
	originalID  int64
	reservedKey string
	scratch     string
	payload     []byte
	pending     store.PendingMediaAssetCopy
}

func newStageProbe(t *testing.T) stageProbe {
	t.Helper()
	env := newObjectEnv(t)
	recordingID := dbtest.Recording(t, env.pool)
	p := stageProbe{
		env: env, recordingID: recordingID, originalID: dbtest.MediaAsset(t, env.pool, recordingID),
		reservedKey: "thumbnails/probe.jpg", payload: []byte("generated thumbnail bytes"),
	}
	p.scratch = t.TempDir() + "/thumbnail.jpg"
	writeFile(t, p.scratch, p.payload)
	p.pending = store.PendingMediaAssetCopy{
		RecordingID: recordingID, Kind: store.AssetKindThumbnail, RelPath: p.reservedKey,
		DerivedGeneration: 0, ReserveNewGeneration: true,
	}
	return p
}

func (p stageProbe) input(key string, size int64, sum []byte) store.ThumbnailPublishInput {
	return store.ThumbnailPublishInput{
		RecordingID: p.recordingID, RelPath: key, SizeBytes: size, SeekMs: 1000, InputAssetID: p.originalID,
		DerivedGeneration: 0, SHA256: sum, PendingCopy: true,
	}
}

func (p stageProbe) logicalSHA(t *testing.T) []byte {
	t.Helper()
	var sum []byte
	if err := p.env.pool.QueryRow(context.Background(),
		`SELECT sha256 FROM media_assets WHERE recording_id = $1 AND kind = 'thumbnail'`, p.recordingID).Scan(&sum); err != nil {
		t.Fatalf("reading thumbnail sha256: %v", err)
	}
	return sum
}

func requireStageProbe(t *testing.T) {
	t.Helper()
	if os.Getenv(stageProbeEnv) != "1" {
		t.Skipf("%s=1 のときだけ走らせる判断用の測定", stageProbeEnv)
	}
}

// 公開の tx が commit した後に応答だけを失っても、公開済みのキーは消さない。
// 取り違えではなく実際に起きる障害なので、常に走らせる。
func TestObjectPublishKeepsKeyWhenCommitSucceededButReportedAnError(t *testing.T) {
	t.Parallel()
	p := newStageProbe(t)
	lost := errors.New("connection lost after commit")
	_, published, err := mediapublish.PublishGeneratedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), p.pending, p.scratch, "image/jpeg", false, nil,
		func(size int64, sum [sha256.Size]byte) (bool, error) {
			if _, err := p.env.media.PublishThumbnail(context.Background(), p.input(p.reservedKey, size, sum[:]), func() error { return nil }); err != nil {
				return false, err
			}
			return false, lost
		})
	if !errors.Is(err, lost) || published {
		t.Fatalf("publish = (%t, %v), want the lost commit response", published, err)
	}
	if got := p.env.copyState(t, p.reservedKey); got != "active" {
		t.Fatalf("copy state = %q, want active", got)
	}
	if !p.env.objectExists(t, p.reservedKey) {
		t.Fatal("cleanup deleted the key of a committed copy")
	}
}

// 予約したキーと公開の tx に渡すキーが食い違うと、計画が古いという誤りで止まる。
// encode はこの誤りを snooze で計画のやり直しに回すので、取り違えが直るまで繰り返す。
func TestStageProbe_CommitKeyDiffersFromReservation(t *testing.T) {
	requireStageProbe(t)
	p := newStageProbe(t)
	_, published, err := mediapublish.PublishGeneratedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), p.pending, p.scratch, "image/jpeg", false, nil,
		func(size int64, sum [sha256.Size]byte) (bool, error) {
			return p.env.media.PublishThumbnail(context.Background(), p.input("thumbnails/other.jpg", size, sum[:]), func() error { return nil })
		})
	t.Logf("published=%t err=%v copy=%s object=%t", published, err, p.env.copyState(t, p.reservedKey), p.env.objectExists(t, p.reservedKey))
	if !errors.Is(err, store.ErrStalePublishPlan) || published {
		t.Fatalf("publish = (%t, %v), want a stale plan", published, err)
	}
	if got := p.env.copyState(t, p.reservedKey); got != "pending" {
		t.Fatalf("reserved copy = %q, want pending until reclaim", got)
	}
	if !p.env.objectExists(t, p.reservedKey) {
		t.Fatal("the key of the live pending copy was deleted")
	}
}

// 公開の tx に Put と違う SHA-256 を渡すと、そのまま公開され、論理行が実体と食い違う。
func TestStageProbe_CommitChecksumDiffersFromPut(t *testing.T) {
	requireStageProbe(t)
	p := newStageProbe(t)
	other := sha256.Sum256([]byte("bytes that were never uploaded"))
	_, published, err := mediapublish.PublishGeneratedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), p.pending, p.scratch, "image/jpeg", false, nil,
		func(size int64, _ [sha256.Size]byte) (bool, error) {
			return p.env.media.PublishThumbnail(context.Background(), p.input(p.reservedKey, size, other[:]), func() error { return nil })
		})
	actual := sha256.Sum256(p.payload)
	t.Logf("published=%t err=%v logical=%x object=%x", published, err, p.logicalSHA(t), actual)
	if err != nil || !published {
		t.Fatalf("publish = (%t, %v), want published", published, err)
	}
	if !bytes.Equal(p.logicalSHA(t), other[:]) {
		t.Fatal("the logical row did not take the wrong checksum")
	}
}

// 予約していないのに予約済みと渡すと、計画が古いという誤りで止まり、Put したキーを消す。
func TestStageProbe_PreparedFlagWithoutReservation(t *testing.T) {
	requireStageProbe(t)
	p := newStageProbe(t)
	_, published, err := mediapublish.PublishGeneratedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), p.pending, p.scratch, "image/jpeg", true, nil,
		func(size int64, sum [sha256.Size]byte) (bool, error) {
			return p.env.media.PublishThumbnail(context.Background(), p.input(p.reservedKey, size, sum[:]), func() error { return nil })
		})
	t.Logf("published=%t err=%v object=%t", published, err, p.env.objectExists(t, p.reservedKey))
	if !errors.Is(err, store.ErrStalePublishPlan) || published {
		t.Fatalf("publish = (%t, %v), want a stale plan", published, err)
	}
	if p.env.objectExists(t, p.reservedKey) {
		t.Fatal("the unowned key was kept")
	}
}
