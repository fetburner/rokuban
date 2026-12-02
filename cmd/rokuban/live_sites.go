package main

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/streamer"
)

// newLiveStreamersBySite は束縛サイトごとに streamer.LiveStreamer を 1 つ作る。
// それぞれ自分の site の mirakc.Client を持つ。bound が空なら空の liveSites を返す。
func newLiveStreamersBySite(bound []config.MirakcSite, cfg streamer.LiveConfig) liveSites {
	sites := make(liveSites, len(bound))
	for _, s := range bound {
		mc := mirakc.NewClient(s.URL, nil)
		sites[s.Site] = streamer.NewLive(mc, s.Site, cfg)
	}
	return sites
}

// liveSites は site 名 → streamer.LiveStreamer の map で、api.Mounter を実装する。
//
// ルートは 1 回だけ登録する。LiveStreamer.Mount は同じ固定パターンを登録するため、
// site ごとに呼ぶと chi が後の登録で黙って上書きし、1 site の LiveStreamer が
// 全 site に応答してしまう。そこで liveSites が 1 回だけ登録し、URL の {site} で
// 対応する LiveStreamer に委譲する。
type liveSites map[string]*streamer.LiveStreamer

// Mount はライブ視聴のルートを登録する。bound sites が 0 なら何も登録しない。
func (ls liveSites) Mount(r chi.Router) {
	if len(ls) == 0 {
		return
	}
	r.Get(streamer.LiveRoutePattern+"/stream", ls.dispatch)
}

// dispatch は URL の {site} に対応する LiveStreamer の Stream へ委譲する。
// 対応する site が無ければ 404 にする。
func (ls liveSites) dispatch(w http.ResponseWriter, r *http.Request) {
	s, ok := ls[chi.URLParam(r, "site")]
	if !ok {
		http.NotFound(w, r)
		return
	}
	s.Stream(w, r)
}
