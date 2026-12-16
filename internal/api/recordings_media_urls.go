package api

import (
	"fmt"
	"net/url"

	"github.com/fetburner/rokuban/internal/store"
)

// recordingPlaybackInput は録画の再生入力（原本か ingest temp）の置き場と世代を返す。
// 取り消し・失敗で終わった録画は入力を指さない。worker の後始末が失敗すると進捗行が残り、その temp を指してしまうためである。
// media.playbackUrl はこの判定だけを使う。
func recordingPlaybackInput(r store.RecordingQueryRow) (storeName string, generation int64, ok bool) {
	if r.HasAbnormallyEndedRecord || r.PlaybackStore == nil || r.PlaybackGeneration == nil {
		return "", 0, false
	}
	return *r.PlaybackStore, *r.PlaybackGeneration, true
}

// storeMediaURL は置き場ごとの URL（原本・コマ）を返す。置き場が無ければ nil を返す。
func storeMediaURL(storeName *string, recordingID int64, name string) *string {
	if storeName == nil {
		return nil
	}
	u := fmt.Sprintf("/api/media/stores/%s/recordings/%d/%s", *storeName, recordingID, name)
	return &u
}

// thumbnailSmallURL は一覧・カード用の小さいサムネイルの URL を返す。小さい版が無ければ streamer が本体を返す。
func thumbnailSmallURL(recordingID int64) string {
	return fmt.Sprintf("/api/media/recordings/%d/thumbnail?size=small", recordingID)
}

// thumbnailXSmallURL は一覧の行用の最小のサムネイルの URL を返す。行専用の版が無ければ streamer が小さい版か本体を返す。
func thumbnailXSmallURL(recordingID int64) string {
	return fmt.Sprintf("/api/media/recordings/%d/thumbnail?size=xsmall", recordingID)
}

// recordingMediaURLs は録画のバイナリ配信の URL を組み立てる。URL の形はサーバーだけが持ち、
// クライアントは組み立てない。encodedProfiles は再生できる encoded のプロファイル。
func recordingMediaURLs(r store.RecordingQueryRow, encodedProfiles []string) RecordingMedia {
	encoded := make([]RecordingEncodedMedia, 0, len(encodedProfiles))
	for _, profile := range encodedProfiles {
		base := fmt.Sprintf("/api/media/recordings/%d/file?profile=%s", r.ID, url.QueryEscape(profile))
		encoded = append(encoded, RecordingEncodedMedia{Profile: profile, Url: base, SubtitlesUrl: base + "&track=subtitles"})
	}
	return RecordingMedia{
		OriginalUrl:        storeMediaURL(r.OriginalStore, r.ID, "file"),
		FrameUrl:           storeMediaURL(r.OriginalStore, r.ID, "frame"),
		ThumbnailUrl:       fmt.Sprintf("/api/media/recordings/%d/thumbnail", r.ID),
		ThumbnailSmallUrl:  thumbnailSmallURL(r.ID),
		ThumbnailXsmallUrl: thumbnailXSmallURL(r.ID),
		SeekTilesUrl:       fmt.Sprintf("/api/media/recordings/%d/seek-tiles", r.ID),
		Encoded:            encoded,
		PlaybackUrl:        recordingTSPlaybackURL(r),
	}
}

// recordingTSPlaybackURL は DB 行が選んだ原本か ingest temp の世代付き URL を返す。
func recordingTSPlaybackURL(r store.RecordingQueryRow) *string {
	storeName, generation, ok := recordingPlaybackInput(r)
	if !ok {
		return nil
	}
	u := fmt.Sprintf("/api/media/stores/%s/recordings/%d/ts/v%d", storeName, r.ID, generation)
	return &u
}
