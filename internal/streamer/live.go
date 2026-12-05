// ライブ視聴（mirakc の放送 TS の中継）の実装。
//
// 契約は docs/api/media/live.md にある。1 リクエストにつき mirakc のストリームを
// 1 本開き、放送 TS をそのまま返す。セッション・変換・画質プロファイルは持たない。
//
// **サービスライブの資源同定では DB を引かない。** パスの (networkId, serviceId) は
// SI の値そのもの（`GET /api/sites/{site}/services` が返すのと同じ id 空間）で、
// mirakc が要求する合成 id への変換は programid.ServiceID による純関数である。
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

// mirakcLiveClient はライブ視聴が必要とする mirakc クライアントの最小面。
// 本番は *mirakc.Client、テストは差し替えて開始失敗・切断のタイミングを制御する。
type mirakcLiveClient interface {
	StreamService(ctx context.Context, serviceID int64, priority int) (io.ReadCloser, error)
}

// LiveStreamer は 1 つの site のライブの中継を配信する。site ごとのインスタンスは cmd/rokuban の newLiveStreamersBySite が作る。
type LiveStreamer struct {
	mirakc        mirakcLiveClient
	site          string
	tunerPriority int
	// ctx が Done になると、進行中の中継（Stream）の mirakc 接続を閉じる。
	ctx context.Context
}

// NewLive は site の中継を配信する LiveStreamer を生成する。ctx が Done になると、
// 進行中の中継の mirakc 接続を閉じる（cmd/rokuban は egCtx を渡す）。
func NewLive(ctx context.Context, mirakcClient *mirakc.Client, site string, tunerPriority int) *LiveStreamer {
	return newLiveStreamer(ctx, mirakcClient, site, tunerPriority)
}

// newLiveStreamer は NewLive と同じ形で、client だけを差し替えられる。テスト用。
func newLiveStreamer(ctx context.Context, client mirakcLiveClient, site string, tunerPriority int) *LiveStreamer {
	return &LiveStreamer{
		mirakc:        client,
		site:          site,
		tunerPriority: tunerPriority,
		ctx:           ctx,
	}
}

// LiveRoutePattern はライブ視聴のルートの固定深さパターン（issue #56 の決定。
// 1 つの nginx 変数で (site, networkId, serviceId) を取り出せる）。OpenAPI には
// 載せない（バイナリ + 長寿命という原本 /file と同じ理由）。
//
// この定数を経由するルート登録者は 2 種類ある: この Mount（1 site 専用、テストが使う）と、
// cmd/rokuban.liveSites.Mount（production。URL の {site} で正しいインスタンスへ委譲する）。
// パターン文字列を 2 か所に手書きすると食い違う経路ができるので、export して
// どちらもこの定数を参照する。
const LiveRoutePattern = "/api/sites/{site}/networks/{networkId}/services/{serviceId}/live"

// Mount はライブ視聴の中継のルートを登録する。production の配線は cmd/rokuban.liveSites.Mount
// が行うので、この Mount はこのパッケージのルートテストが使う。
func (ls *LiveStreamer) Mount(r chi.Router) {
	r.Get(LiveRoutePattern+"/stream", ls.Stream)
}

// Stream は mirakc の放送 TS をそのまま中継する（1 リクエスト = mirakc への 1 ストリーム）。
//
// Range は無視して常に 200 を返す（伸び続けるストリームに範囲は無い）。mirakc が
// ストリームを開けなければ 503 を返し、mirakc の状態コードは漏らさない（枯渇が
// ルートの無い 404 と見分けられなくなるため）。再試行はしない。視聴者が切断すると
// r.Context() が切れ、mirakc への接続が閉じてチューナーが解放される。
func (ls *LiveStreamer) Stream(w http.ResponseWriter, r *http.Request) {
	serviceID, ok := ls.resolveRequest(w, r)
	if !ok {
		return
	}
	// 視聴者の切断（r.Context）か、停止（ls.ctx）で中継を切る。停止で切らないと
	// http.Server.Shutdown が中継の終わりを待ち、猶予を使い切ってしまう。
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer context.AfterFunc(ls.ctx, cancel)()
	body, err := ls.mirakc.StreamService(ctx, serviceID, ls.tunerPriority)
	if err != nil {
		// 視聴者が先に去った失敗（cancel）は、運用上の異常ではないので WARN にしない。
		// 応答は常に 503 を書く（何も書かずに返すと net/http が空の 200 にする）。
		if r.Context().Err() == nil {
			slog.WarnContext(r.Context(), "live stream: mirakc did not open the stream", "service_id", serviceID, "err", err)
		}
		http.Error(w, "live stream unavailable", http.StatusServiceUnavailable)
		return
	}
	defer func() { _ = body.Close() }()

	h := w.Header()
	h.Set("Content-Type", "video/MP2T")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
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

// resolveRequest はパスから (site, networkId, serviceId) を取り出し、site が
// このプロセスの担当（`--sites` で束縛された site）と一致することを確かめたうえで、
// mirakc に渡す合成 service id を返す。DB は引かない --- 合成は programid.ServiceID の純関数。
//
// **mirakc へ渡るのは常にここで組み立てた整数であり、URL の文字列ではない。**
// パスセグメントを 16 bit 符号なし整数として解析できなければ 400 を返して
// 打ち切るので、細工した値が mirakc の別エンドポイントへの要求に化ける経路が無い
// （TestLiveStream_RejectsHostileIDSegments が %2F・クエリ注入・符号付き・
// 桁あふれ・全角数字を、TestLiveStream_MirakcPathIsComposedFromPathSegments が
// 実際に mirakc が受け取るパスとクエリを固定する）。「不明な id は mirakc が拒否
// する」という mirakc 側の挙動には依存しない --- 起動に失敗した理由が何であれ
// Stream が 503 にまとめる（issue #217）。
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
// いずれも SI 上は 16 bit 符号なし整数なので上限をそこに取る。合成
// （programid.ServiceID = networkID*100_000 + serviceID）が可逆であるためには
// serviceID < 100_000 が必要で、16 bit 上限（65535）はそれを満たす。
// strconv.ParseUint(s, 10, 16) は空文字・符号付き・基数接頭辞・アンダースコア
// 区切り・全角数字・65535 超をすべて弾く。
//
// **十進の正準形だけを受ける（先頭ゼロを弾く）。** ParseUint は `01024` を 1024 と
// して受ける。中継は合成後の整数で mirakc を引くので、別名を許しても中継は動く。
// それでも弾くのは、1 つのチャンネルを指す URL を 1 つに保つためである。受け付ける
// 形は後から広げられるが、一度受けた別名を後から拒むと、それに頼ったクライアントが
// 壊れる。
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
