package mediapublish_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"testing"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

// 公開の段階（予約・成果物・Put・公開の tx）の間で値を取り違えたときの結果を測る。
// 予約のキーと世代、成果物のサイズと SHA-256 は store.PublishedObject 1 つで渡り、値を作るのは
// 公開の手順だけである（TestPublishedObjectIsBuiltOnlyByThePublishStep）。予約済みかどうかは
// PrepareGeneratedObject が返す PreparedCopy で渡る。下の測定は、それでも試験の中で
// 取り違えを無理に作ったときに何が起きるかを見る。結果は docs/storage/publish.md の
// 「段階の間の値の受け渡し」に残す。取り違えは実装の誤りでしか起きないので、既定では走らせない。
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

func (p stageProbe) input(object store.PublishedObject) store.ThumbnailPublishInput {
	return store.ThumbnailPublishInput{
		RecordingID: p.recordingID, SeekMs: 1000, InputAssetID: p.originalID, Object: object,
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
	_, published, err := mediapublish.PublishGeneratedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), p.pending, p.scratch, "image/jpeg", nil,
		func(object store.PublishedObject) (bool, error) {
			if _, err := p.env.media.PublishThumbnail(context.Background(), p.input(object), func() error { return nil }); err != nil {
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
// 公開の手順が渡す値はキーを予約から取るので、この取り違えは store.NewPublishedObject を
// 公開の手順の外で呼ばないと書けない。encode はこの誤りを snooze で計画のやり直しに回す。
func TestStageProbe_CommitKeyDiffersFromReservation(t *testing.T) {
	requireStageProbe(t)
	p := newStageProbe(t)
	_, published, err := mediapublish.PublishGeneratedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), p.pending, p.scratch, "image/jpeg", nil,
		func(object store.PublishedObject) (bool, error) {
			other := p.pending
			other.RelPath = "thumbnails/other.jpg"
			var sum [sha256.Size]byte
			copy(sum[:], object.SHA256())
			return p.env.media.PublishThumbnail(context.Background(), p.input(store.NewPublishedObject(other, object.SizeBytes(), sum)), func() error { return nil })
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
// 公開の手順が渡す値は SHA-256 を Put した内容から取るので、この取り違えも
// store.NewPublishedObject を公開の手順の外で呼ばないと書けない。store はその値を見分けられない。
func TestStageProbe_CommitChecksumDiffersFromPut(t *testing.T) {
	requireStageProbe(t)
	p := newStageProbe(t)
	other := sha256.Sum256([]byte("bytes that were never uploaded"))
	_, published, err := mediapublish.PublishGeneratedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), p.pending, p.scratch, "image/jpeg", nil,
		func(object store.PublishedObject) (bool, error) {
			return p.env.media.PublishThumbnail(context.Background(), p.input(store.NewPublishedObject(p.pending, object.SizeBytes(), other)), func() error { return nil })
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

// 予約していないのに予約済みとして公開しようとすると、Put の前に誤りで止まる。予約済みの証拠は
// PrepareGeneratedObject が返す PreparedCopy だけで、ゼロ値は PublishPreparedObject が拒む。
// 予約済みかどうかを bool で渡していたときは、Put してから公開の tx が計画が古いという誤りで止めていた。
func TestStageProbe_PreparedFlagWithoutReservation(t *testing.T) {
	requireStageProbe(t)
	p := newStageProbe(t)
	commitCalled := false
	_, published, err := mediapublish.PublishPreparedObject(context.Background(), mustTestDerivedPublishTarget(p.env.objects, p.env.media), mediapublish.PreparedCopy{}, p.scratch, "image/jpeg", nil,
		func(object store.PublishedObject, _ []store.PublishedObject) (bool, error) {
			commitCalled = true
			return p.env.media.PublishThumbnail(context.Background(), p.input(object), func() error { return nil })
		})
	t.Logf("published=%t err=%v object=%t", published, err, p.env.objectExists(t, p.reservedKey))
	if err == nil || published || commitCalled {
		t.Fatalf("publish = (%t, %v), commit called %t; want an error before any commit", published, err, commitCalled)
	}
	if p.env.objectExists(t, p.reservedKey) {
		t.Fatal("an object was put without a reservation")
	}
}

// touchRecordingStore は、置き場への問い合わせと書き込みを数える。
type touchRecordingStore struct {
	objstore.Store
	touched int
}

func (s *touchRecordingStore) Head(ctx context.Context, key string) (objstore.Object, error) {
	s.touched++
	return s.Store.Head(ctx, key)
}

func (s *touchRecordingStore) Put(ctx context.Context, key string, body io.Reader, size int64, sum [sha256.Size]byte, contentType string) error {
	s.touched++
	return s.Store.Put(ctx, key, body, size, sum, contentType)
}

// 予約の証拠を持たない公開は、置き場に触れず、commit もせずに止まる。常に走らせる。
func TestPublishPreparedObjectRejectsACopyThatWasNotPrepared(t *testing.T) {
	t.Parallel()
	p := newStageProbe(t)
	objects := &touchRecordingStore{Store: p.env.objects}
	commitCalled := false
	_, published, err := mediapublish.PublishPreparedObject(context.Background(), mustTestDerivedPublishTarget(objects, p.env.media), mediapublish.PreparedCopy{}, p.scratch, "image/jpeg", nil,
		func(store.PublishedObject, []store.PublishedObject) (bool, error) {
			commitCalled = true
			return true, nil
		})
	if err == nil || published || commitCalled || objects.touched != 0 {
		t.Fatalf("publish = (%t, %v), commit called %t, store touched %d times; want an error before touching the store", published, err, commitCalled, objects.touched)
	}
}
