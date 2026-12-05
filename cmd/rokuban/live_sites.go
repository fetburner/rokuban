package main

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/streamer"
)

// newLiveStreamersBySite は束縛サイトごとに streamer.LiveStreamer を 1 つ作る
// （issue #532 の「含むもの」4: streamer.NewLive を site ごとに作り、URL の
// {site} で選ぶ）。それぞれ自分の site の mirakc.Client を持つ。bound が空
// （0 サイト束縛）なら空の liveSites を返し、Mount は何もしない。ctx が Done に
// なると、進行中の中継の mirakc 接続を閉じる。
func newLiveStreamersBySite(ctx context.Context, bound []config.MirakcSite, tunerPriority int) liveSites {
	sites := make(liveSites, len(bound))
	for _, s := range bound {
		mc := mirakc.NewClient(s.URL, nil)
		sites[s.Site] = streamer.NewLive(ctx, mc, s.Site, tunerPriority)
	}
	return sites
}

// liveSites は site 名 → streamer.LiveStreamer の map で、api.Mounter を
// 実装する。ライブ視聴のリクエストを URL の `{site}` セグメントで選んだ
// LiveStreamer へ委譲する（issue #532 の「含むもの」4「URL の {site} で選ぶ
// （URL は既に site を運ぶ）」）。
//
// **ルートは 1 回だけ登録する。** LiveStreamer.Mount はどのインスタンスも
// 同じ固定パターン
// （`/api/sites/{site}/networks/{networkId}/services/{serviceId}/live/...`）を
// 登録する。chi は同一パターン + メソッドの 2 度目の Handle 呼び出しを
// エラーにせず黙って上書きするため（実際に確認した最小再現: 同じパターンで
// 2 回 r.Get すると、後から登録したハンドラだけが応答する）、site ごとに
// LiveStreamer.Mount を N 回呼ぶと「最後に登録した 1 site の LiveStreamer が
// 全 site のリクエストに応答する」という壊れ方になる。liveSites はこれを
// 避けるため、ルートは自分で 1 回だけ登録し、実処理を site ごとの
// LiveStreamer に委譲する。
type liveSites map[string]*streamer.LiveStreamer

// Mount はライブ視聴の中継のルートを登録する。bound sites が 0 なら何も登録しない
// （中央プロセスに「このサイト」は無いので登録するルートも無い）。
func (ls liveSites) Mount(r chi.Router) {
	if len(ls) == 0 {
		return
	}
	// 中継は `/stream`。chi の優先順位には頼らず、TestLiveSites_DispatchesByURLSite と
	// internal/streamer の TestLiveStream_RelaysBytesWithHeaders が固定する。
	r.Get(streamer.LiveRoutePattern+"/stream", ls.dispatch((*streamer.LiveStreamer).Stream))
}

// dispatch は method（LiveStreamer.Stream）を、URL の {site} に対応する
// LiveStreamer に対して呼ぶ http.HandlerFunc を返す。対応する site が無ければ
// 404 にする（LiveStreamer.resolveRequest が site 不一致を 404 にするのと同じ形に揃える）。
func (ls liveSites) dispatch(method func(*streamer.LiveStreamer, http.ResponseWriter, *http.Request)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s, ok := ls[chi.URLParam(r, "site")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		method(s, w, r)
	}
}
