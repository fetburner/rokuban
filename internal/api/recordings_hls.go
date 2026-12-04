package api

import (
	"fmt"
	"net/url"

	"github.com/fetburner/rokuban/internal/store"
)

type recordingPlaybackConfig struct {
	enabled  bool
	profiles []LiveProfileSummary
}

// recordingHLSInput は録画の入力（原本か ingest temp）の置き場と世代を返す。
// 取り消し・失敗で終わった録画は入力を指さない。worker の後始末が失敗すると進捗行が残り、その temp を指してしまうためである。
// hlsPlayback と media.playbackUrl はこの判定だけを使う。
func recordingHLSInput(r store.RecordingQueryRow) (storeName string, generation int64, ok bool) {
	if r.HasAbnormallyEndedRecord || r.HLSStore == nil || r.HLSGeneration == nil {
		return "", 0, false
	}
	return *r.HLSStore, *r.HLSGeneration, true
}

func (c recordingPlaybackConfig) urls(r store.RecordingQueryRow) []RecordingHLSPlayback {
	result := make([]RecordingHLSPlayback, 0)
	storeName, generation, ok := recordingHLSInput(r)
	if !c.enabled || !ok {
		return result
	}
	for _, profile := range c.profiles {
		result = append(result, RecordingHLSPlayback{
			Profile:   profile.Name,
			MasterUrl: fmt.Sprintf("/api/media/stores/%s/recordings/%d/hls/v%d/%s/master.m3u8", storeName, r.ID, generation, profile.Name),
		})
	}
	return result
}

// storeMediaURL は置き場ごとの URL（原本・コマ）を返す。置き場が無ければ nil を返す。
func storeMediaURL(storeName *string, recordingID int64, name string) *string {
	if storeName == nil {
		return nil
	}
	u := fmt.Sprintf("/api/media/stores/%s/recordings/%d/%s", *storeName, recordingID, name)
	return &u
}

// recordingMediaURLs は録画のバイナリ配信の URL を組み立てる。URL の形はサーバーだけが持ち、
// クライアントは組み立てない。encodedProfiles は再生できる encoded のプロファイル。
// thumbnailSmallURL は一覧・カード用の小さいサムネイルの URL を返す。小さい版が無ければ streamer が本体を返す。
func thumbnailSmallURL(recordingID int64) string {
	return fmt.Sprintf("/api/media/recordings/%d/thumbnail?size=small", recordingID)
}

func recordingMediaURLs(r store.RecordingQueryRow, encodedProfiles []string) RecordingMedia {
	encoded := make([]RecordingEncodedMedia, 0, len(encodedProfiles))
	for _, profile := range encodedProfiles {
		base := fmt.Sprintf("/api/media/recordings/%d/file?profile=%s", r.ID, url.QueryEscape(profile))
		encoded = append(encoded, RecordingEncodedMedia{Profile: profile, Url: base, SubtitlesUrl: base + "&track=subtitles"})
	}
	return RecordingMedia{
		OriginalUrl:       storeMediaURL(r.OriginalStore, r.ID, "file"),
		FrameUrl:          storeMediaURL(r.OriginalStore, r.ID, "frame"),
		ThumbnailUrl:      fmt.Sprintf("/api/media/recordings/%d/thumbnail", r.ID),
		ThumbnailSmallUrl: thumbnailSmallURL(r.ID),
		SeekTilesUrl:      fmt.Sprintf("/api/media/recordings/%d/seek-tiles", r.ID),
		Encoded:           encoded,
		PlaybackUrl:       recordingTSPlaybackURL(r),
	}
}

// recordingTSPlaybackURL は DB 行が選んだ原本か ingest temp の世代付き URL を返す。
// recording_hls.enabled は ffmpeg 変換だけを制御するため、この URL の有無には使わない。
func recordingTSPlaybackURL(r store.RecordingQueryRow) *string {
	storeName, generation, ok := recordingHLSInput(r)
	if !ok {
		return nil
	}
	u := fmt.Sprintf("/api/media/stores/%s/recordings/%d/ts/v%d", storeName, r.ID, generation)
	return &u
}
