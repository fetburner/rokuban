package api

import (
	"bytes"
	"encoding/json"
	"io"
	"io/fs"
	"mime"
	"net/http"
	pathpkg "path"
	"regexp"
	"strconv"
	"strings"
)

// apiPathPrefix は SPA フォールバックに落としてはならないパスの接頭辞。
const apiPathPrefix = "/api/"

// apiPathExact は接頭辞に一致しない API 側のパス（`/api` そのもの）。
// SPA のクライアントルートに `/api` は無いので、末尾スラッシュの有無で
// 「404」と「HTML 200」に分かれるのを防ぐ。
const apiPathExact = "/api"

// assetContentHash は Vite の出力名の形（assets/<name>-<8 文字>.<拡張子>）だけで判定する。
// ハッシュの文字集合に - を含むので、- を含む 8 文字で終わる非ハッシュ名も immutable と判定される。
var assetContentHash = regexp.MustCompile(`^assets/.+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$`)

// isAPIPath は SPA フォールバックの対象外（= API 側）かを返す。
func isAPIPath(path string) bool {
	return path == apiPathExact || strings.HasPrefix(path, apiPathPrefix)
}

// spaOrAPINotFound は未マッチのリクエストを振り分けるハンドラを返す。
// `/api/` 配下は 404（JSON）、それ以外は fallback へ渡す。
//
// **`/api/` を index.html に落とすと「無い」が「200 の HTML」になる。**
// 実害の出た経路（issue #209）: live.enabled が false のとき streamer はライブの
// ルートを一切登録しないので
// `GET /api/sites/{site}/networks/{networkId}/services/{serviceId}/live/playlist.m3u8`
// は未マッチになるが、SPA フォールバックが index.html を 200 で返していた。
// フロントの probeLivePlaylist は `response.ok` を見るので probe は通り、その後
// hls.js / <video> が HTML を m3u8 として解釈できずに再生エラーになる ---
// 「無効な機能」ではなく「壊れた再生」として見えていた。
//
// 同じ形は登録されないルートすべてに効く（api ロール単独の `/api/events` など。
// router.go の Mounter のコメントが「生えない（404 になる）」と書いていた挙動は、
// SPA を配る構成では実際には HTML 200 だった）。
func spaOrAPINotFound(fallback http.Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if isAPIPath(r.URL.Path) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			// 生成ハンドラのエラー応答（ErrorResponse）と同じ形にして、
			// フロントの apiErrorMessage がそのまま本文を読めるようにする。
			_ = json.NewEncoder(w).Encode(ErrorResponse{Error: "not found"})
			return
		}
		fallback.ServeHTTP(w, r)
	}
}

// writeBindError は生成ハンドラのパラメータ束縛エラーを ErrorResponse で返す。
// 生成コードは *RequiredParamError / *InvalidParamFormatError などを渡してくる。
// メッセージはそのまま載せる --- どのパラメータが不正かは利用者が直せる情報で、
// 内部実装を漏らす類ではない（strconv のエラー文字列までは含むが、これは
// 入力そのものの説明である）。
func writeBindError(w http.ResponseWriter, _ *http.Request, err error) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusBadRequest)
	_ = json.NewEncoder(w).Encode(ErrorResponse{Error: err.Error()})
}

// NewSPAHandler は Vite ビルド出力を配信する http.Handler を返す。
// - /assets/* のハッシュ付きファイルには immutable キャッシュヘッダーを付与
// - それ以外は no-cache（デプロイ直後に最新を返すため）
// - 存在しないパスはすべて index.html へフォールバック（SPA クライアントルーティング対応）
//
// ハッシュを持たないのは index.html と public/ 由来のファイル（favicon.svg,
// favicon.ico, apple-touch-icon.png）で、いずれも内容が変わってもパスが変わらない。
// 埋め込んだ FS の ModTime はゼロ値なので http.ServeContent は Last-Modified も
// ETag も出せず、Cache-Control がないとブラウザのヒューリスティックキャッシュに
// 委ねることになる。差し替えたのに古いファビコンが出続ける形で効く。
func NewSPAHandler(distFS fs.FS) http.Handler {
	fileServer := http.FileServerFS(distFS)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/")
		if isCompressionSidecarPath(path) {
			http.NotFound(w, r)
			return
		}

		// ファイルが実在すればそのまま配信（キャッシュヘッダー付き）
		if info, err := fs.Stat(distFS, path); err == nil {
			if isHashedSPAAsset(path) {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			} else {
				w.Header().Set("Cache-Control", "no-cache")
			}
			if info.IsDir() {
				fileServer.ServeHTTP(w, r)
				return
			}
			serveSPAFile(w, r, distFS, path, info)
			return
		}

		// SPA フォールバック: index.html を no-cache で返す
		w.Header().Set("Cache-Control", "no-cache")
		if info, err := fs.Stat(distFS, "index.html"); err == nil && !info.IsDir() {
			serveSPAFile(w, r, distFS, "index.html", info)
			return
		}
		http.NotFound(w, r)
	})
}

// serveSPAFile は選んだ表現（identity か事前圧縮版）を開いて配信する。
// Content-Type は常に identity 側のパスの拡張子で決める。
func serveSPAFile(w http.ResponseWriter, r *http.Request, distFS fs.FS, path string, info fs.FileInfo) {
	coding := "identity"
	servedPath := path
	if isCompressibleSPAPath(path) {
		addVary(w.Header())
		available := []string{"br", "gzip", "identity"}
		if len(r.Header.Values("Range")) > 0 {
			available = []string{"identity"}
		} else {
			for _, candidate := range []string{"br", "gzip"} {
				if _, statErr := fs.Stat(distFS, compressionSidecarPath(path, candidate)); statErr != nil {
					available = removeCoding(available, candidate)
				}
			}
		}
		selected, ok := selectContentEncoding(r.Header, available)
		if !ok {
			// 406 は Accept-Encoding で決まる応答でアセットの内容ではないため、immutable を引き継がず no-store にする。
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusNotAcceptable)
			return
		}
		coding = selected
		if coding != "identity" {
			servedPath = compressionSidecarPath(path, coding)
		}
	}

	file, err := distFS.Open(servedPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer func() { _ = file.Close() }()
	stat, err := file.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	// io.ReadSeeker を実装していればそのまま渡す（embed.FS の ReadFile は毎回複製を作る）。
	// Seek を持たない fs.File は全体を読んで bytes.Reader に包む。
	content, ok := file.(io.ReadSeeker)
	if !ok {
		data, readErr := io.ReadAll(file)
		if readErr != nil {
			http.NotFound(w, r)
			return
		}
		content = bytes.NewReader(data)
	}

	// Content-Encoding は読み込みに成功してから付ける。失敗時に 404 へ残らないように。
	if coding != "identity" {
		w.Header().Set("Content-Encoding", coding)
	}
	if contentType := mime.TypeByExtension(strings.ToLower(pathpkg.Ext(path))); contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	// http.ServeContent は Content-Encoding が付くと GET の Content-Length を出さないため、
	// Range が無いときは送る表現のサイズを先に設定する。Range があるときは ServeContent に任せる。
	if len(r.Header.Values("Range")) == 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(stat.Size(), 10))
	}
	http.ServeContent(statusHeaderWriter{w}, r, path, info.ModTime(), content)
}

// statusHeaderWriter は 200 以外の応答から Content-Length を外す。
// ServeContent は 304 や 412 で本体を書かないが、先に設定した長さが残ると
// クライアントは本体の不足として読み切れない。
type statusHeaderWriter struct{ http.ResponseWriter }

func (w statusHeaderWriter) WriteHeader(status int) {
	if status != http.StatusOK {
		w.Header().Del("Content-Length")
	}
	w.ResponseWriter.WriteHeader(status)
}

// Unwrap は http.ResponseController のために元の ResponseWriter を返す。
func (w statusHeaderWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func isCompressibleSPAPath(path string) bool {
	switch strings.ToLower(pathpkg.Ext(path)) {
	case ".js", ".css", ".json", ".html":
		return true
	default:
		return false
	}
}

func isCompressionSidecarPath(path string) bool {
	for _, coding := range []string{".br", ".gz"} {
		if strings.HasSuffix(path, coding) && isCompressibleSPAPath(strings.TrimSuffix(path, coding)) {
			return true
		}
	}
	return false
}

func compressionSidecarPath(path, coding string) string {
	if coding == "gzip" {
		return path + ".gz"
	}
	return path + "." + coding
}

func isHashedSPAAsset(path string) bool {
	return assetContentHash.MatchString(path)
}

func removeCoding(codings []string, target string) []string {
	result := make([]string, 0, len(codings)-1)
	for _, coding := range codings {
		if coding != target {
			result = append(result, coding)
		}
	}
	return result
}
