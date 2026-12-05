package api

import (
	"io"
	"io/fs"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
)

const brotliDir = ".brotli"

var encodingQValue = regexp.MustCompile(`^(0(\.[0-9]{0,3})?|1(\.0{0,3})?)$`)

// privateAssetPath は埋め込み用の圧縮済みファイルを公開 URL にしない。
// FileServer と同じように正規化し、区切りの追加や .. 経由も拒む。
func privateAssetPath(requestPath string) bool {
	clean := path.Clean("/" + requestPath)
	return clean == "/"+brotliDir || strings.HasPrefix(clean, "/"+brotliDir+"/") ||
		strings.HasSuffix(clean, ".br")
}

func encodingQuality(params string, present bool) float64 {
	if !present {
		return 1
	}
	key, value, found := strings.Cut(params, "=")
	value = strings.TrimSpace(value)
	if !found || !strings.EqualFold(strings.TrimSpace(key), "q") || !encodingQValue.MatchString(value) {
		return 0
	}
	q, _ := strconv.ParseFloat(value, 64)
	return q
}

// prefersBrotli は明示された br だけを選び、より高い明示の gzip や identity は妨げない。
// それ以外の交渉は従来の gzhttp に委ねる。ワイルドカードだけでは br にしない。
func prefersBrotli(fields []string) bool {
	br := -1.0
	other := 0.0
	for _, field := range fields {
		for member := range strings.SplitSeq(field, ",") {
			coding, params, present := strings.Cut(member, ";")
			coding = strings.TrimSpace(coding)
			switch {
			case strings.EqualFold(coding, "br"):
				q := encodingQuality(params, present)
				// 重複した指定では低い方を使い、拒否を上書きしない。
				if br < 0 || q < br {
					br = q
				}
			case strings.EqualFold(coding, "gzip"), strings.EqualFold(coding, "identity"):
				other = max(other, encodingQuality(params, present))
			}
		}
	}
	return br > 0 && br >= other
}

// brotliAssetResponse は ServeContent の正しい長さをそのまま使う。
// 成功前に Content-Encoding を設定すると ServeContent は長さを書かず、
// 304 や 412 にも圧縮表現のヘッダーを誤って付けることになる。
type brotliAssetResponse struct{ http.ResponseWriter }

func (w brotliAssetResponse) WriteHeader(status int) {
	if status == http.StatusOK {
		w.Header().Set("Content-Encoding", "br")
		w.Header().Del("Accept-Ranges")
	}
	w.ResponseWriter.WriteHeader(status)
}

// serveBrotliAsset はキャッシュ可能な JS/CSS の完全な GET にだけ事前圧縮版を返す。
// Range と HEAD は圧縮ミドルウェアを含む従来の配信経路に任せる。
func serveBrotliAsset(w http.ResponseWriter, r *http.Request, distFS fs.FS, name string, original fs.FileInfo) bool {
	if r.Method != http.MethodGet || r.Header.Get("Range") != "" ||
		(path.Ext(name) != ".js" && path.Ext(name) != ".css") ||
		!original.Mode().IsRegular() || original.Size() < minCompressionSize ||
		!prefersBrotli(r.Header.Values("Accept-Encoding")) {
		return false
	}
	compressed, err := distFS.Open(brotliDir + "/" + name + ".br")
	if err != nil {
		return false
	}
	defer func() { _ = compressed.Close() }()
	info, err := compressed.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() >= original.Size() {
		return false
	}
	content, ok := compressed.(io.ReadSeeker)
	if !ok {
		return false
	}

	w.Header().Add("Vary", "Accept-Encoding")
	// MIME と条件付き GET は元の名前・更新時刻で扱う。埋め込み FS には検証子がない。
	http.ServeContent(brotliAssetResponse{w}, r, name, original.ModTime(), content)
	return true
}
