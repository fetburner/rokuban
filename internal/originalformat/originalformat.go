// Package originalformat は録画原本のコンテナ形式と、その権威を置く。
//
// 形式の権威は供給元の record が返す MIME（mirakc の content.type）である。
// ingest（供給元から取り込む経路）は、放送種別（GR / BS / CS）・サービスの種別・
// ファイル名の拡張子から形式を推測しない。供給元 record の無い復旧走査（rescue）
// だけは、例外として拡張子（.ts / .m2ts）で原本とみなす。ingest で推測を許すと、
// 同じ放送種別で別の形式を返す供給元や、別の種別で同じ形式を返す供給元を
// 誤って扱う。
//
// 形式は ingest が record を最初に観測した時点で確定する。Rokuban が扱えない
// 形式は原本としてコミットしない（安全な拒否）。TS 固有の検査記録や再生方式が
// 非 TS の原本に付くより、エッジに record を残して取り込まない方が安全である。
package originalformat

import (
	"errors"
	"fmt"
	"mime"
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

// ContentTypeTS は mirakc が TS の record に付ける MIME であり、TS の原本を
// 配信するときの MIME でもある。
const ContentTypeTS = "video/MP2T"

// Committed は、Rokuban が原本としてコミットする形式である。ingest の temp も同じ形式である。
//
// 形式は DB に保存しない。ingest は FromContentType が解決した形式がこの値と
// 一致する record だけを取り込み、それ以外は rel_path を予約する前に拒否する。
// だから、コミット済みの原本と取り込み中の temp は全て TS である。原本の形式を
// 読む側（配信の MIME、ブラウザの再生方式、CM 検出の入力）は、形式を自分で
// 仮定せずにこの値を読み、形式ごとの違いは Format のメソッドで引く。第二の形式を受け入れる
// ときは、形式を永続化し、読む側がこの値の代わりに資産ごとの形式を受け取るように
// 差し替える（docs/recording/ingest.md「原本の形式の権威」）。
const Committed = TS

// Playback は、原本または取り込み中の temp をブラウザで直接再生する方式である。
// 派生物（encoded）の再生は形式に依存しないので、ここでは扱わない。
type Playback string

const (
	// PlaybackNone は直接再生できないことを表す。再生は派生物だけになる。
	PlaybackNone Playback = ""
	// PlaybackBroadcastTS は、放送 TS をそのまま配り、ブラウザ側の TS 再生
	// （web/src/lib/use-ts-session.ts）で demux する方式である（#2438）。
	PlaybackBroadcastTS Playback = "broadcast-ts"
)

// CMDetectInput は、CM 検出のツール（JLSE・logoframe）が原本を読む入力の種類である。
// 派生物（encoded）は入力にしないので、ここでは扱わない。
type CMDetectInput string

const (
	// CMDetectInputNone は、ツールが読めないことを表す。
	CMDetectInputNone CMDetectInput = ""
	// CMDetectInputBroadcastTS は、放送 TS として読ませる入力である。
	CMDetectInputBroadcastTS CMDetectInput = "broadcast-ts"
)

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
		return ContentTypeTS
	default:
		return "application/octet-stream"
	}
}

// Playback は f をブラウザで直接再生する方式を返す。
// 知らない形式は PlaybackNone とし、TS のプレイヤーへ渡さない。
func (f Format) Playback() Playback {
	switch f {
	case TS:
		return PlaybackBroadcastTS
	default:
		return PlaybackNone
	}
}

// CMDetectInput は、f を CM 検出のツールへ渡すときの入力の種類を返す。
// 知らない形式は CMDetectInputNone とし、放送 TS として渡さない。
func (f Format) CMDetectInput() CMDetectInput {
	switch f {
	case TS:
		return CMDetectInputBroadcastTS
	default:
		return CMDetectInputNone
	}
}

// FromContentType は供給元が返した MIME から Format を解決する。
//
// MIME のパラメータは無視し、メディアタイプだけを大文字小文字を無視して比べる。
// パースできない値は ErrUnsupported とする。
// 空文字は「供給元が形式を返さない」を表す。現行 mirakc の録画契約は
// TS だけを書くことなので、契約に基づいて TS とする（拡張子や放送種別からの
// 推測ではない）。空でない未知の値は ErrUnsupported を返し、TS として
// 成功させない。
func FromContentType(contentType string) (Format, error) {
	trimmed := strings.TrimSpace(contentType)
	if trimmed == "" {
		return TS, nil
	}
	// MIME のパラメータ（; foo=bar）は形式の判定に使わない。
	mediaType, _, err := mime.ParseMediaType(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: content type %q: %w", ErrUnsupported, contentType, err)
	}
	if strings.EqualFold(mediaType, ContentTypeTS) {
		return TS, nil
	}
	return "", fmt.Errorf("%w: content type %q", ErrUnsupported, contentType)
}
