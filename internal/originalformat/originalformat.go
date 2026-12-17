// Package originalformat は録画原本のコンテナ形式と、その権威を置く。
//
// 形式の権威は供給元の record が返す MIME（mirakc の content.type）である。
// 放送種別（GR / BS / CS）・サービスの種別・ファイル名の拡張子から形式を推測しない。
// 推測を許すと、同じ放送種別で別の形式を返す供給元や、別の種別で同じ形式を返す
// 供給元を誤って扱う。
//
// 形式は ingest が record を最初に観測した時点で確定する。Rokuban が扱えない
// 形式は原本としてコミットしない（安全な拒否）。TS 固有の検査記録や再生方式が
// 非 TS の原本に付くより、エッジに record を残して取り込まない方が安全である。
package originalformat

import (
	"errors"
	"fmt"
	"strings"
)

// ErrUnsupported は、供給元が返した形式を Rokuban が扱えないことを表す。
var ErrUnsupported = errors.New("unsupported original format")

// Format は原本のコンテナ形式である。
type Format string

const (
	// TS は MPEG-2 Transport Stream（188 バイト固定長パケット）である。
	// 現行 mirakc の録画が返す唯一の形式で、拡張子は .m2ts、MIME は video/MP2T。
	TS Format = "ts"
)

// contentTypeTS は mirakc が TS の record に付ける MIME である。
const contentTypeTS = "video/MP2T"

// Valid は f が Rokuban の知っている形式かを返す。
func (f Format) Valid() bool {
	return f == TS
}

// Extension は原本のファイル名に付ける拡張子を返す。テンプレートには含めない。
// 知らない形式には拡張子を付けない（空文字）。
func (f Format) Extension() string {
	switch f {
	case TS:
		return ".m2ts"
	default:
		return ""
	}
}

// ContentType は原本を配信するときの MIME を返す。
// 知らない形式は application/octet-stream とし、TS と誤認させない。
func (f Format) ContentType() string {
	switch f {
	case TS:
		return contentTypeTS
	default:
		return "application/octet-stream"
	}
}

// FromContentType は供給元が返した MIME から Format を解決する。
//
// 空文字は「供給元が形式を返さない」を表す。現行 mirakc の録画契約は
// TS だけを書くことなので、契約に基づいて TS とする（拡張子や放送種別からの
// 推測ではない）。空でない未知の値は ErrUnsupported を返し、TS として
// 成功させない。
func FromContentType(contentType string) (Format, error) {
	normalized := strings.ToLower(strings.TrimSpace(contentType))
	switch normalized {
	case "", strings.ToLower(contentTypeTS):
		return TS, nil
	default:
		return "", fmt.Errorf("%w: content type %q", ErrUnsupported, contentType)
	}
}
