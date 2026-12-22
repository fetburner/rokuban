// Package mediapublish は派生物を置き場と DB に公開する手順を持つ。
package mediapublish

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

// ObjectCompanion は本体と同じ公開で置く副ファイルで、自分の pending のコピー行を持つ。
type ObjectCompanion struct {
	// Pending は副ファイルの予約。SizeBytes は公開の手順が Path から数えて書く。
	Pending     store.PendingMediaAssetCopy
	Path        string
	ContentType string
}

const generatedObjectCleanupTimeout = 10 * time.Second

// GuardOperationPutObject は、guard に渡す本体の Put の前の操作名。呼び出し側がこの Put だけを見分けるのに使う。
const GuardOperationPutObject = "putting generated object"

// DerivedPublishTarget は、生成ジョブが派生物を物理保存して DB に公開する宛先である。
// 置き場の名前・objstore・DB の公開契約を一組で持つ。原本を読むマウントや、
// 配置方針が決める最終的な派生物の置き場とは別の値である。
//
// 型が保証するのは 3 つが揃っていることまでで、objstore と DB の契約が本当にその名前の
// 置き場を指すかは証明できない。この対応は cmd の配線とそのテストが担う。
type DerivedPublishTarget struct {
	storeName string
	objects   objstore.Store
	publisher store.DerivedMediaPublisher
}

// NewDerivedPublishTarget は、3 つが揃った公開先を返す。3 つとも空なら公開先なしとして
// (nil, nil) を返す。派生物の FS の置き場をこのプロセスがマウントしていない構成で使う。
// 一部だけが空、または typed nil の interface を渡すと error を返す。
func NewDerivedPublishTarget(storeName string, objects objstore.Store, publisher store.DerivedMediaPublisher) (*DerivedPublishTarget, error) {
	if storeName == "" && nilInterface(objects) && nilInterface(publisher) {
		return nil, nil
	}
	if storeName == "" || nilInterface(objects) || nilInterface(publisher) {
		return nil, fmt.Errorf("derived publish target requires a store name, object store, and DB publisher")
	}
	return &DerivedPublishTarget{storeName: storeName, objects: objects, publisher: publisher}, nil
}

func nilInterface(value any) bool {
	if value == nil {
		return true
	}
	v := reflect.ValueOf(value)
	switch v.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return v.IsNil()
	default:
		return false
	}
}

// StoreName は出力先の置き場の設定上の名前を返す。
func (t *DerivedPublishTarget) StoreName() string {
	if t == nil {
		return ""
	}
	return t.storeName
}

// Objects は生成物の出力に使う object store を返す。
func (t *DerivedPublishTarget) Objects() objstore.Store {
	if t == nil {
		return nil
	}
	return t.objects
}

// Publisher は生成物を確定させる DB の契約を返す。
func (t *DerivedPublishTarget) Publisher() store.DerivedMediaPublisher {
	if t == nil {
		return nil
	}
	return t.publisher
}

// PreparedCopy は、[PrepareGeneratedObject] が commit した pending のコピー行である。
// 値を作れるのは PrepareGeneratedObject だけで、ゼロ値は [PublishPreparedObject] が拒否する。
// 予約済みかどうかを bool で渡すと、予約していないのに予約済みと渡せてしまい、公開の tx が
// 計画が古いという誤りで止まるまで気づかない。値そのものを予約の証拠にして、その取り違えを書けなくする。
type PreparedCopy struct {
	pending  store.PendingMediaAssetCopy
	prepared bool
}

// RelPath は予約したコピーのキーを返す。
func (p PreparedCopy) RelPath() string { return p.pending.RelPath }

// PrepareGeneratedObject は、Put より前に pending のコピー行を commit し、その行を返す。
// 生成に時間がかかる encode は、生成の前に世代を予約するためにこれを使い、生成の後に
// [PublishPreparedObject] で公開する。PreparePendingMediaAssetCopy の誤り（ErrGenerationAdvanced など）はそのまま返す。
func PrepareGeneratedObject(ctx context.Context, target *DerivedPublishTarget, pending store.PendingMediaAssetCopy) (PreparedCopy, error) {
	publisher := target.Publisher()
	if target.StoreName() == "" || target.Objects() == nil || publisher == nil {
		return PreparedCopy{}, fmt.Errorf("derived publish target is required")
	}
	if err := publisher.PreparePendingMediaAssetCopy(ctx, pending); err != nil {
		return PreparedCopy{}, err
	}
	return PreparedCopy{pending: pending, prepared: true}, nil
}

// Generation は予約したコピーの世代を返す。
func (p PreparedCopy) Generation() int64 { return p.pending.DerivedGeneration }

// PublishGeneratedObject は派生物の置き場への公開を、予約・Put・DB 公開の順に進める。
// encode・thumbnail・seek tiles・小さいサムネイルは同じ pending copy の公開契約に従うため、この手順を共有する。
//
//  1. pending のコピー行を commit する（[PublishPreparedObject] では呼び出し側が済ませている）。
//  2. 宣言サイズどおりに読み切った全体の SHA-256 を照合しながら Put する。
//  3. commit が公開の tx で pending を active にし、SHA-256 を論理行へ書く。
//
// commit が受け取る [store.PublishedObject] は、予約したキーと世代と、Put したサイズと SHA-256 を
// 1 つにした値である。呼び出し側は値をそのまま公開の入力に入れ、4 つを別々に詰めない。
//
// guard は Put と DB commit の直前に呼び、メディア置き場のマウント状態を再確認する。
// commit は Put の後に呼ぶ。通常の未公開 pending は reclaim まで保持するが、
// pending row が公開中に退役し、終了時に live copy が無ければ自分の key を削除する。
func PublishGeneratedObject(
	ctx context.Context,
	target *DerivedPublishTarget,
	pending store.PendingMediaAssetCopy,
	scratchPath, contentType string,
	guard func(operation string) error,
	commit func(store.PublishedObject) (bool, error),
) (size int64, published bool, retErr error) {
	return publishGeneratedObject(ctx, target, pending, false, scratchPath, contentType, guard,
		func(object store.PublishedObject, _ []store.PublishedObject) (bool, error) { return commit(object) })
}

// PublishPreparedObject は、[PrepareGeneratedObject] で予約済みのコピーを、Put・DB 公開の順に公開する。
// 手順と引数の意味は [PublishGeneratedObject] と同じである。companions を渡すと本体の後に Put し、commit は
// companions と同じ順の公開の値を受け取る。prepared がゼロ値なら何もせずに error を返す。
func PublishPreparedObject(
	ctx context.Context,
	target *DerivedPublishTarget,
	prepared PreparedCopy,
	scratchPath, contentType string,
	guard func(operation string) error,
	commit func(object store.PublishedObject, companions []store.PublishedObject) (bool, error),
	companions ...ObjectCompanion,
) (size int64, published bool, retErr error) {
	if !prepared.prepared {
		return 0, false, errors.New("publishing a prepared object requires a copy returned by PrepareGeneratedObject")
	}
	return publishGeneratedObject(ctx, target, prepared.pending, true, scratchPath, contentType, guard, commit, companions...)
}

func publishGeneratedObject(
	ctx context.Context,
	target *DerivedPublishTarget,
	pending store.PendingMediaAssetCopy,
	pendingPrepared bool,
	scratchPath, contentType string,
	guard func(operation string) error,
	commit func(store.PublishedObject, []store.PublishedObject) (bool, error),
	companions ...ObjectCompanion,
) (size int64, published bool, retErr error) {
	objects := target.Objects()
	publisher := target.Publisher()
	if target.StoreName() == "" || objects == nil || publisher == nil {
		return 0, false, fmt.Errorf("derived publish target is required")
	}
	var uploadedKeys []string
	defer func() {
		if published || len(uploadedKeys) == 0 {
			return
		}
		if cleanupErr := cleanupGeneratedObjectsIfUnowned(ctx, publisher, objects, uploadedKeys); cleanupErr != nil {
			retErr = combineGeneratedObjectCleanupError(retErr, cleanupErr)
		}
	}()
	size, checksum, err := hashObjectFile(ctx, scratchPath)
	if err != nil {
		return 0, false, fmt.Errorf("hashing generated object %q: %w", pending.RelPath, err)
	}
	pending.SizeBytes = size
	if err := RequireGeneratedObjectKeyAvailable(ctx, objects, pending.RelPath); err != nil {
		// 相手の公開が先に Put したキーは、相手の pending 行が持っている。Put の no-replace 負けと
		// 同じなので nil で抜ける（TestSeekTilesWorkerUsesAttemptUniqueScratchForOverlappingAttempts）。
		// pendingPrepared は自分の行を既に持つので、判定に含めると孤児キーを見逃す（TestObjectPublishFailsOnOrphanKeyWithoutLiveOwner）。
		live, liveErr := occupantIsLiveCopy(ctx, publisher, pending.RelPath, err, pendingPrepared)
		if liveErr != nil {
			return 0, false, liveErr
		}
		if live {
			return 0, false, nil
		}
		return 0, false, err
	}
	for _, companion := range companions {
		if err := RequireGeneratedObjectKeyAvailable(ctx, objects, companion.Pending.RelPath); err != nil {
			return 0, false, err
		}
	}
	if !pendingPrepared {
		if err := publisher.PreparePendingMediaAssetCopy(ctx, pending); err != nil {
			if errors.Is(err, store.ErrGenerationAdvanced) {
				return 0, false, nil
			}
			return 0, false, fmt.Errorf("recording pending object copy: %w", err)
		}
	}
	if guard != nil {
		if err := guard(GuardOperationPutObject); err != nil {
			return 0, false, err
		}
	}
	putSucceeded, err := uploadObjectFileTracked(ctx, objects, pending.RelPath, scratchPath, size, checksum, contentType)
	if putSucceeded {
		uploadedKeys = append(uploadedKeys, pending.RelPath)
	}
	if err != nil {
		if errors.Is(err, objstore.ErrAlreadyExists) && !putSucceeded {
			// Another publisher won the no-replace race for this reserved key. Its
			// pending row owns the bytes and will either activate or reclaim them.
			return 0, false, nil
		}
		return 0, false, err
	}
	companionObjects := make([]store.PublishedObject, 0, len(companions))
	for _, companion := range companions {
		object, key, err := putCompanionObject(ctx, publisher, objects, companion, guard)
		companionObjects = append(companionObjects, object)
		if key != "" {
			uploadedKeys = append(uploadedKeys, key)
		}
		if errors.Is(err, store.ErrGenerationAdvanced) {
			return 0, false, nil
		}
		if err != nil {
			return size, false, err
		}
	}
	if guard != nil {
		if err := guard("committing generated object"); err != nil {
			return size, false, err
		}
	}
	published, err = commit(store.NewPublishedObject(pending, size, checksum), companionObjects)
	if err != nil {
		// A stale plan can also leave a live pending row for normal reclaim. A
		// missing-row sentinel identifies a reclaim race. The deferred owner check
		// also covers failures before commit, such as a companion Put error.
		if errors.Is(err, store.ErrPendingMediaAssetCopyMissing) && !errors.Is(err, store.ErrStalePublishPlan) {
			return 0, false, nil
		}
		return size, false, err
	}
	if !published {
		return 0, false, nil
	}
	return size, published, nil
}

// putCompanionObject は companion の pending の行を commit してから Put し、公開の値を返す。
// Put できたキーは、失敗を返すときも呼び出し側の後始末のために返す。
func putCompanionObject(
	ctx context.Context,
	publisher store.DerivedMediaPublisher,
	objects objstore.Store,
	companion ObjectCompanion,
	guard func(operation string) error,
) (object store.PublishedObject, uploadedKey string, err error) {
	size, checksum, err := hashObjectFile(ctx, companion.Path)
	if err != nil {
		return object, "", fmt.Errorf("hashing companion object %q: %w", companion.Pending.RelPath, err)
	}
	reservation := companion.Pending
	reservation.SizeBytes = size
	// 本体と同じく、Put より前に pending の行を commit する。公開に至らなければ reclaim がキーを消す。
	if err := publisher.PreparePendingMediaAssetCopy(ctx, reservation); err != nil {
		return object, "", fmt.Errorf("recording pending companion copy: %w", err)
	}
	if guard != nil {
		if err := guard("putting generated companion object"); err != nil {
			return object, "", err
		}
	}
	putSucceeded, err := uploadObjectFileTracked(ctx, objects, reservation.RelPath, companion.Path, size, checksum, companion.ContentType)
	if putSucceeded {
		uploadedKey = reservation.RelPath
	}
	if err != nil {
		return object, uploadedKey, err
	}
	return store.NewPublishedObject(reservation, size, checksum), uploadedKey, nil
}

// cleanupGeneratedObjectsIfUnowned は、Put したキーのうち生きたコピー行が無いものを消す。
func cleanupGeneratedObjectsIfUnowned(ctx context.Context, publisher store.DerivedMediaPublisher, objects objstore.Store, keys []string) error {
	checkCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), generatedObjectCleanupTimeout)
	defer cancel()
	var unowned []string
	for _, key := range keys {
		live, err := publisher.HasLiveMediaAssetCopy(checkCtx, key)
		if err != nil {
			return fmt.Errorf("checking ownership of uploaded generated object %q: %w", key, err)
		}
		if !live {
			unowned = append(unowned, key)
		}
	}
	return deleteUnpublishedGeneratedObjects(ctx, objects, unowned)
}

func combineGeneratedObjectCleanupError(publishErr, cleanupErr error) error {
	if publishErr == nil {
		return fmt.Errorf("cleaning up unpublished generated objects: %w", cleanupErr)
	}
	if errors.Is(publishErr, store.ErrStalePublishPlan) {
		// Do not let EncodeWorker treat a failed ownership check as a clean stale-plan replan.
		return fmt.Errorf("checking cleanup ownership after stale publish plan (%s): %w", publishErr.Error(), cleanupErr)
	}
	return errors.Join(publishErr, fmt.Errorf("cleaning up generated objects after %s: %w", publishErr.Error(), cleanupErr))
}

func deleteUnpublishedGeneratedObjects(ctx context.Context, objects objstore.Store, keys []string) error {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), generatedObjectCleanupTimeout)
	defer cancel()
	var cleanupErr error
	// 副ファイルは本体の後に Put したので、逆順で消す。
	for i := len(keys) - 1; i >= 0; i-- {
		if err := objects.Delete(cleanupCtx, keys[i]); err != nil {
			objstore.RecordError("delete", err)
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("deleting generated object %q: %w", keys[i], err))
		}
	}
	return cleanupErr
}

// occupantIsLiveCopy は、公開前の空き確認が返した checkErr が「キーは既に占有されている」なら、
// その占有者に生きた行（相手の pending か active）があるかを返す。pendingPrepared なら自分の行を
// 既に持つので数えてはならない。判定に含めると、自分の行を理由に孤児キーを見逃す。
func occupantIsLiveCopy(ctx context.Context, publisher store.DerivedMediaPublisher, relPath string, checkErr error, pendingPrepared bool) (bool, error) {
	if pendingPrepared || !errors.Is(checkErr, objstore.ErrAlreadyExists) {
		return false, nil
	}
	live, err := publisher.HasLiveMediaAssetCopy(ctx, relPath)
	if err != nil {
		return false, fmt.Errorf("checking owner of occupied generated object %q: %w", relPath, err)
	}
	return live, nil
}

// RequireGeneratedObjectKeyAvailable は key に既存のオブジェクトがあればエラーを返す。
// 公開時と encode の事前予約時は既存オブジェクトを上書きしないためにこの判定を共有する。
func RequireGeneratedObjectKeyAvailable(ctx context.Context, objects objstore.Store, key string) error {
	_, err := objects.Head(ctx, key)
	if err == nil {
		return fmt.Errorf("generated object key %q is already occupied: %w", key, objstore.ErrAlreadyExists)
	}
	if errors.Is(err, objstore.ErrNotFound) {
		return nil
	}
	objstore.RecordError("head", err)
	return fmt.Errorf("checking generated object key %q: %w", key, err)
}

func hashObjectFile(ctx context.Context, path string) (int64, [sha256.Size]byte, error) {
	var checksum [sha256.Size]byte
	info, err := os.Stat(path)
	if err != nil {
		return 0, checksum, fmt.Errorf("stating generated object: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return 0, checksum, fmt.Errorf("generated object is not a non-empty regular file: %s", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return 0, checksum, fmt.Errorf("opening generated object: %w", err)
	}
	hash := sha256.New()
	n, err := CopyWithContext(ctx, hash, f)
	closeErr := f.Close()
	if err != nil {
		return 0, checksum, fmt.Errorf("reading generated object: %w", err)
	}
	if closeErr != nil {
		return 0, checksum, fmt.Errorf("closing generated object after hashing: %w", closeErr)
	}
	if n != info.Size() {
		return 0, checksum, fmt.Errorf("generated object size changed while hashing: read %d bytes, stat reported %d", n, info.Size())
	}
	copy(checksum[:], hash.Sum(nil))
	return info.Size(), checksum, nil
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

// CopyWithContext は公開と転送の読み取りをキャンセル時に止める。
func CopyWithContext(ctx context.Context, dst io.Writer, src io.Reader) (int64, error) {
	return io.Copy(dst, contextReader{ctx: ctx, r: src})
}

func uploadObjectFileTracked(ctx context.Context, objects objstore.Store, key, path string, size int64, checksum [sha256.Size]byte, contentType string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, fmt.Errorf("reopening generated object %q: %w", key, err)
	}
	putErr := objects.Put(ctx, key, f, size, checksum, contentType)
	closeErr := f.Close()
	if putErr != nil {
		objstore.RecordError("put", putErr)
		return false, fmt.Errorf("putting generated object %q: %w", key, putErr)
	}
	if closeErr != nil {
		return true, fmt.Errorf("closing generated object %q after upload: %w", key, closeErr)
	}
	return true, nil
}

// ObjectContentType は生成元と転送先で同じ拡張子に同じ Content-Type を付ける。
func ObjectContentType(relPath string) string {
	switch strings.ToLower(filepath.Ext(relPath)) {
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".mkv":
		return "video/x-matroska"
	case ".webm":
		return "video/webm"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".vtt":
		return "text/vtt; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}
