package reservation

import (
	"encoding/json"
	"fmt"
)

// Options は reservations.base / overrides の jsonb 構造。
// jsonb 内は camelCase（Go/JSON 規約）。
// EncodeProfiles は *[]string: nil=未指定、&[]string{}=エンコードなし override。
//
// FilenameTemplate は rules.filename_template（ruler が base に載せる）または
// ユーザーの明示的な上書き（program_overrides.overrides）由来の Go text/template
// テンプレート文字列。reconciler が予約行のスナップショットだけから
// internal/contentpath で展開する（docs/recording.md §3.2）。ルール作成/更新時に
// internal/contentpath.Validate で構文・実行時エラーを検証し 400 で弾く
// （internal/api/rules.go の validateRuleInput）。ContentPath（フルパスの直接
// 指定）とは別物で、両方指定された場合は ContentPath が勝つ
// （reconciler.createSchedule 参照）。
type Options struct {
	Skip             *bool     `json:"skip,omitempty"`
	Priority         *int      `json:"priority,omitempty"`
	ContentPath      *string   `json:"contentPath,omitempty"`
	FilenameTemplate *string   `json:"filenameTemplate,omitempty"`
	EncodeProfiles   *[]string `json:"encodeProfiles,omitempty"`
	KeepOriginal     *string   `json:"keepOriginal,omitempty"`
}

// InvalidEffectiveOptionsError は、マージ後の予約オプションの組み合わせが不正なことを表す。
// 型付きにしてあるので、呼び出し側は API の 400 に写せる。
type InvalidEffectiveOptionsError struct {
	Message string
}

// Error は不正な組み合わせの説明を返す。
func (e *InvalidEffectiveOptionsError) Error() string { return e.Message }

// IsSkipped は実効の skip 判定（`opts.Skip != nil && *opts.Skip`）に名前を付けたもの。
//
// 「skip か」という共通の判定に名前を付け、呼び出し側で条件を重複させない。
func (o Options) IsSkipped() bool {
	return o.Skip != nil && *o.Skip
}

// Effective は base に overrides をマージした結果を返す。
func (o *Options) Effective(base *Options) Options {
	if base == nil {
		if o == nil {
			return Options{}
		}
		return *o
	}
	eff := *base
	if o == nil {
		eff.EncodeProfiles = cloneStringSlicePtr(eff.EncodeProfiles)
		return eff
	}
	if o.Skip != nil {
		eff.Skip = o.Skip
	}
	if o.Priority != nil {
		eff.Priority = o.Priority
	}
	if o.ContentPath != nil {
		eff.ContentPath = o.ContentPath
	}
	if o.FilenameTemplate != nil {
		eff.FilenameTemplate = o.FilenameTemplate
	}
	if o.EncodeProfiles != nil {
		eff.EncodeProfiles = o.EncodeProfiles
	}
	eff.EncodeProfiles = cloneStringSlicePtr(eff.EncodeProfiles)
	if o.KeepOriginal != nil {
		eff.KeepOriginal = o.KeepOriginal
	}
	return eff
}

// EffectiveOptions は base（ruler の導出結果）と overrides（program_overrides の
// ユーザー上書き）と intentAction（program_intents.action）から実効オプションを
// 組む。予約行・program_overrides 行の 2 つの jsonb を扱う箇所はすべてここを
// 通し、Unmarshal の失敗を握りつぶさない。
//
// skip の解決は docs/recording.md §4.2 の式に従う:
//
//	effective.skip = (action = 'skip') OR (意図がなく base.skip)
//
// つまり**意図があれば action だけが skip を決める**。action = 'record' なら
// base.skip が true でも false を返す --- M2-6 の重複排除が base に skip を
// 立てても、ユーザーの「録れ」意図が勝つ（同 §4.2「dedup skip（重複排除）」）。
// 意図が無いときだけ base / overrides 由来の skip がそのまま効く。
//
// action は overrides とは別表（program_intents）にあるので base 側の skip を
// 上書きする形になり、jsonb マージに細工を仕込む必要がない。
func EffectiveOptions(base, overrides []byte, intentAction *string) (Options, error) {
	var b *Options
	if len(base) > 0 {
		var v Options
		if err := json.Unmarshal(base, &v); err != nil {
			return Options{}, fmt.Errorf("unmarshalling base: %w", err)
		}
		b = &v
	}

	var o *Options
	if len(overrides) > 0 {
		var v Options
		if err := json.Unmarshal(overrides, &v); err != nil {
			return Options{}, fmt.Errorf("unmarshalling overrides: %w", err)
		}
		o = &v
	}

	eff := o.Effective(b)
	// 意図があれば action が skip を決め切る（record なら false で上書きする）。
	// ここを *intentAction == IntentSkip のときだけ true を書く形にすると、
	// action='record' かつ base.skip=true の予約が skip されたままになる。
	if intentAction != nil {
		skip := *intentAction == IntentSkip
		eff.Skip = &skip
	}
	return eff, nil
}

// ValidateEffectiveKeepOriginal は実効値（base + overrides をマージした結果）の
// keepOriginal / encodeProfiles の組み合わせを検証する。違反は *InvalidEffectiveOptionsError。
//
// keepOriginal='until_encoded' なのに encodeProfiles が空（未指定、または明示的な空配列）だと、
// 削除 reconcile の派生物完備判定（ListUntilEncodedOriginalsToDelete）が空配列で恒真になり、
// サムネイルが 1 枚あるだけで唯一のコピーである原本が物理削除される
// （docs/storage.md §6「唯一のコピーを消すパスがない」への違反、issue #104）。
// rules の validateRuleInput と rules テーブルの CHECK
// （keep_original <> 'until_encoded' OR cardinality(encode_profiles) > 0）と同じ規律を上書きにも揃える。
// リクエスト単体では組み合わせが見えない（keepOriginal だけを送る、encodeProfiles だけを reset する等）
// ので、必ずマージ後の実効値に対して呼ぶ。
func ValidateEffectiveKeepOriginal(eff Options) error {
	if eff.KeepOriginal == nil || *eff.KeepOriginal != KeepOriginalUntilEncoded {
		return nil
	}
	if eff.EncodeProfiles == nil || len(*eff.EncodeProfiles) == 0 {
		return &InvalidEffectiveOptionsError{
			Message: fmt.Sprintf(
				"effective keepOriginal is %q but effective encodeProfiles is empty "+
					"(after merging with existing overrides and the rule's base); "+
					"specify encodeProfiles or keep keepOriginal as %q",
				KeepOriginalUntilEncoded, KeepOriginalAlways),
		}
	}
	return nil
}

// FrozenKeepOriginal は、keepOriginal とエンコードプロファイルの実効値から、ingest が原本と一緒に凍結する
// 保持の方針を返す。凍結の行の CHECK に反する組は原本を残す方へ倒す。
//   - 未指定は always
//   - until_encoded でもプロファイルが空なら always（原本を消す条件が恒真になるため。ValidateEffectiveKeepOriginal）
//   - 既知でない値は always。known は false を返し、呼び出し側が記録する
//
// ingest の凍結と、予約の一覧が返す実効の保持の方針は、この 1 つの関数で決める。
// 満杯見込みは予約の保持の方針で今後の消費を数えるので、凍結と食い違うと見込みが外れる。
func FrozenKeepOriginal(keepOriginal *string, encodeProfiles *[]string) (frozen string, known bool) {
	if keepOriginal == nil {
		return KeepOriginalAlways, true
	}
	switch *keepOriginal {
	case KeepOriginalAlways:
		return KeepOriginalAlways, true
	case KeepOriginalUntilEncoded:
		if encodeProfiles == nil || len(*encodeProfiles) == 0 {
			return KeepOriginalAlways, true
		}
		return KeepOriginalUntilEncoded, true
	default:
		return KeepOriginalAlways, false
	}
}

// IntentRecord は「録れ」。手動予約、およびルール由来予約への上書き。
const IntentRecord = "record"

// IntentSkip は「録るな」。どのルール経由でも一貫して除外される。
const IntentSkip = "skip"

// KeepOriginalAlways は原本を常に保持するポリシー。
const KeepOriginalAlways = "always"

// KeepOriginalUntilEncoded はエンコード済みアセットが揃うまで原本を保持するポリシー。
const KeepOriginalUntilEncoded = "until_encoded"

func cloneStringSlicePtr(p *[]string) *[]string {
	if p == nil {
		return nil
	}
	c := make([]string, len(*p))
	copy(c, *p)
	return &c
}
