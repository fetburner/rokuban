// ライブ視聴（mirakc の放送 TS の中継）。
//
// 1 リクエスト = mirakc への 1 ストリーム。変換（ffmpeg・HLS）もセッションも持たない。
// 視聴者が接続を切ると要求の context が切れ、mirakc への接続も閉じて
// チューナーが解放される。同じサービスの共有は mirakc が行う。
//
// URL はセッション ID を持たない固定深さ
// `/api/sites/{site}/networks/{networkId}/services/{serviceId}/live/stream`。
// (networkId, serviceId) は SI の値で、mirakc の合成 id への変換は
// programid.ServiceID による純関数。
package streamer

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/programid"
)

// LiveConfig はライブ視聴の設定。
type LiveConfig struct {
	// Enabled が false なら Mount はライブのルートを登録しない。
	Enabled bool

	// TunerPriority は mirakc への X-Mirakurun-Priority に載せる値。
	TunerPriority int
}

// mirakcLiveClient はライブ視聴が必要とする mirakc クライアントの最小面。
// 本番は *mirakc.Client、テストは差し替える。
type mirakcLiveClient interface {
	StreamService(ctx context.Context, serviceID int64, priority int) (io.ReadCloser, error)
}

// LiveStreamer はライブ視聴のルートを配信する。単一の site にだけ対応する。
// cmd/rokuban は site ごとに 1 つ作り、URL の {site} で選ぶ。
type LiveStreamer struct {
	mirakc mirakcLiveClient
	site   string
	cfg    LiveConfig
}

// NewLive は site 用の LiveStreamer を生成する。
func NewLive(mirakcClient *mirakc.Client, site string, cfg LiveConfig) *LiveStreamer {
	return newLive(mirakcClient, site, cfg)
}

func newLive(client mirakcLiveClient, site string, cfg LiveConfig) *LiveStreamer {
	return &LiveStreamer{mirakc: client, site: site, cfg: cfg}
}

// LiveRoutePattern はライブ視聴のルートの固定深さパターン。
const LiveRoutePattern = "/api/sites/{site}/networks/{networkId}/services/{serviceId}/live"

// Mount は単体利用（このパッケージのテスト）のためのルート登録。
// 本番は cmd/rokuban が site をまたいで 1 回だけ登録する。
func (ls *LiveStreamer) Mount(r chi.Router) {
	if !ls.cfg.Enabled {
		return
	}
	r.Get(LiveRoutePattern+"/stream", ls.Stream)
}

// Stream は mirakc の放送 TS をそのまま中継する。
//
// Range ヘッダは無視して常に 200 を返す（長さの無い入力として扱う）。
// mirakc のストリームを開けなければ 503 を返す。
func (ls *LiveStreamer) Stream(w http.ResponseWriter, r *http.Request) {
	serviceID, ok := ls.resolveRequest(w, r)
	if !ok {
		return
	}
	body, err := ls.mirakc.StreamService(r.Context(), serviceID, ls.cfg.TunerPriority)
	if err != nil {
		slog.WarnContext(r.Context(), "live stream: mirakc did not open the stream", "service_id", serviceID, "err", err)
		http.Error(w, "live stream unavailable", http.StatusServiceUnavailable)
		return
	}
	defer func() { _ = body.Close() }()

	h := w.Header()
	h.Set("Content-Type", "video/MP2T")
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	// 読んだ分を都度 flush する。書き込みエラー（視聴者の切断）で止まり、
	// defer の Close が mirakc 側の接続を閉じてチューナーを解放する。
	_, err = io.Copy(flushWriter{w: w, rc: http.NewResponseController(w)}, body)
	if err != nil && !errors.Is(err, context.Canceled) {
		slog.DebugContext(r.Context(), "live stream: copy ended", "service_id", serviceID, "err", err)
	}
}

// flushWriter は Write のたびに flush する。
type flushWriter struct {
	w  io.Writer
	rc *http.ResponseController
}

func (f flushWriter) Write(p []byte) (int, error) {
	n, err := f.w.Write(p)
	if err != nil {
		return n, err
	}
	if err := f.rc.Flush(); err != nil {
		return n, err
	}
	return n, nil
}

// resolveRequest は site とパスの id を検査し、合成 id を返す。
func (ls *LiveStreamer) resolveRequest(w http.ResponseWriter, r *http.Request) (int64, bool) {
	if chi.URLParam(r, "site") != ls.site {
		http.NotFound(w, r)
		return 0, false
	}
	networkID, ok := parseSIID(chi.URLParam(r, "networkId"))
	if !ok {
		http.Error(w, "invalid network id", http.StatusBadRequest)
		return 0, false
	}
	serviceID, ok := parseSIID(chi.URLParam(r, "serviceId"))
	if !ok {
		http.Error(w, "invalid service id", http.StatusBadRequest)
		return 0, false
	}
	return programid.ServiceID(networkID, serviceID), true
}

// parseSIID は SI の network_id / service_id を表すパスセグメントを解析する。
//
// 16 bit 符号なし整数だけを受け、十進の正準形（先頭ゼロ無し）に限る。
// 先頭ゼロを許すと URL の別名（`1024` と `01024`）ができ、前段の鍵が割れる。
func parseSIID(s string) (int, bool) {
	if len(s) > 1 && s[0] == '0' {
		return 0, false
	}
	v, err := strconv.ParseUint(s, 10, 16)
	if err != nil {
		return 0, false
	}
	return int(v), true
}
