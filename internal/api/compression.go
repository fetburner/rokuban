package api

import (
	"compress/gzip"
	"net/http"

	"github.com/klauspost/compress/gzhttp"
)

// minCompressionSize 未満の応答は圧縮しない。
const minCompressionSize = 1024

var (
	// compressJSON は生成 API の JSON 応答を gzip する。レイテンシを優先して最速のレベルにする。
	// Mounter の SSE・メディア経路は生成 API グループの外にあるため対象にならない。
	compressJSON = newCompressor(gzip.BestSpeed, []string{"application/json"})

	// compressStatic は SPA の配信物のうちテキスト系の応答を gzip する。
	// JS の型は環境の mime 表で application/javascript にもなりうるので両方入れる。
	// text/plain は拡張子の無いテキスト（THIRD_PARTY_NOTICES など）に付く。
	compressStatic = newCompressor(gzip.DefaultCompression, []string{
		"text/html", "text/javascript", "application/javascript", "text/css", "text/plain",
		"image/svg+xml", "application/json",
	})
)

// newCompressor は types の応答だけを gzip するミドルウェアを返す。
// Accept-Encoding の交渉（q 値・identity・ワイルドカード）、Vary、Range 応答の除外は gzhttp に任せる。
// zstd は無効にする。gzhttp は既定で zstd を有効にして優先するので、gzip に固定して挙動を 1 つにする
// （テスト・計測の対象も gzip だけである）。
func newCompressor(level int, types []string) func(http.Handler) http.Handler {
	wrap, err := gzhttp.NewWrapper(
		gzhttp.MinSize(minCompressionSize),
		gzhttp.CompressionLevel(level),
		gzhttp.EnableZstd(false),
		gzhttp.ContentTypes(types),
	)
	if err != nil {
		// 引数はすべて定数で、起動時にだけ評価される。
		panic("api: invalid compression options: " + err.Error())
	}
	return func(h http.Handler) http.Handler { return wrap(h) }
}
