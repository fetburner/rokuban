package store

import (
	"context"
	"slices"
	"time"
)

// RuleTextMatch は、ルールが番組の文字列項目に適用する条件である。
type RuleTextMatch struct {
	Target        string
	Mode          string
	Value         string
	CaseSensitive bool
	Negate        bool
}

// RuleService は、ルールが対象とする放送サービスである。
type RuleService struct {
	NetworkID int32
	ServiceID int32
}

// RuleTimeWindow は、ルールが対象とする曜日と時刻の範囲である。
type RuleTimeWindow struct {
	Weekdays int32
	StartSec int32
	EndSec   int32
}

// RuleInput は、ルール本体と子条件の保存内容である。
//
// ポインタのフィールドが nil のときは、ルールの既定値を使う。子条件の nil と空は
// 同じ意味で、どちらも子行を作らない。
type RuleInput struct {
	Name                string
	Description         *string
	Enabled             *bool
	Priority            *int32
	IsFree              *bool
	DurationMinMs       *int64
	DurationMaxMs       *int64
	PeriodStartAt       *time.Time
	PeriodEndAt         *time.Time
	DedupeEnabled       *bool
	DedupeThreshold     *float32
	DedupeWindowSeconds *int64
	KeepOriginal        *string
	EncodeProfiles      *[]string
	FilenameTemplate    *string
	Metadata            *map[string]any
	TextMatches         []RuleTextMatch
	Services            []RuleService
	ChannelTypes        []string
	Genres              []int16
	Times               []RuleTimeWindow
	Sites               []string
}

// Rule は、ルール本体とその子条件を表す。
type Rule struct {
	ID                  int64
	Name                string
	Description         string
	Enabled             bool
	Priority            int32
	IsFree              *bool
	DurationMinMs       *int64
	DurationMaxMs       *int64
	PeriodStartAt       *time.Time
	PeriodEndAt         *time.Time
	DedupeEnabled       bool
	DedupeThreshold     *float32
	DedupeWindowSeconds *int64
	KeepOriginal        string
	EncodeProfiles      []string
	FilenameTemplate    string
	Metadata            map[string]any
	TextMatches         []RuleTextMatch
	Services            []RuleService
	ChannelTypes        []string
	Genres              []int16
	Times               []RuleTimeWindow
	Sites               []string
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// RuleDeleteResult はルール削除時の予約の内訳と、ruler を起動する対象サイトを表す。
type RuleDeleteResult struct {
	DeletedReservations  int64
	DetachedReservations int64
	Sites                []string
}

// Rules は API が使う録画ルールの読み書きを提供する。
//
// 各書き込みメソッドはルール本体と子表を 1 つのトランザクションで確定する。
// Delete は意図の無い予約の削除とルールの削除も同じトランザクションで行う。
// 検査: 「writes advance ruler input revisions」（Create・Update・Delete の版の前進）。
type Rules interface {
	// List は子条件を含むルールを優先度降順、ID 昇順で返す。
	List(ctx context.Context) ([]Rule, error)
	// Get は子条件を含むルールを返す。存在しないときは ErrNotFound を返す。
	Get(ctx context.Context, id int64) (Rule, error)
	// Sites は保存済みの対象 site を返す。ルールが無い場合は空の一覧を返す。
	Sites(ctx context.Context, id int64) ([]string, error)
	// Create はルール本体と全ての子条件を原子的に作成する。
	// 同じ tx で、対象 site の ruler 入力の版を 1 進める。sites が空のルールは構成の全 site を対象とする。
	// 検査: 「create child failure rolls back」。
	Create(ctx context.Context, in RuleInput) (Rule, error)
	// Update はルール本体と全ての子条件を置き換える。同じルールへの更新は直列化する。
	// 同じ tx で、更新前と更新後の対象 site の両方について ruler 入力の版を 1 進める。
	// どちらかの sites が空なら構成の全 site を進める。
	// 検査: 「update replaces all children atomically」、「same-rule updates serialize」。
	Update(ctx context.Context, id int64, in RuleInput) (Rule, error)
	// Delete は、意図の無い予約の削除とルールの削除を原子的に行う。
	// 意図のある予約は残し、ルールを削除すると録画と予約からルール参照が外れる。
	// 予約の意図の有無は削除の tx の中で判定する。削除と並行して入った意図の予約も消さない（契約テストでは未検証）。
	// 結果には削除前の対象 site を含める。
	// 同じ tx で、削除前の対象 site の ruler 入力の版を 1 進める（sites が空だったルールは構成の全 site）。
	// 検査: 「delete preserves reservations with intent」、「delete failure keeps reservations without intent」。
	Delete(ctx context.Context, id int64) (RuleDeleteResult, error)
}

// RuleImport は EPGStation の識別子でルールを冪等に取り込む。
// EPGStation のルール ID の保存方法は store の内側に閉じ、呼び出し側は見ない。
//
// 既存のルールを更新するとき、Description・Priority・DedupeEnabled・DedupeThreshold・
// DedupeWindowSeconds・KeepOriginal・EncodeProfiles は既存の値を残し、RuleInput の
// 同じフィールドは使わない。EPGStation のルールからの変換はこれらの値を作らないので、
// 入力の値で置き換えると、再取り込みのたびに既定値へ戻ってしまう。Metadata も既存値を残す。
// EPGStation の識別子は rule_import_keys 表に保存する。Name・Enabled・IsFree・
// DurationMinMs・DurationMaxMs・PeriodStartAt・PeriodEndAt・FilenameTemplate と
// 子条件は入力で置き換える。
type RuleImport interface {
	// ImportEPGStationRule は EPGStation rule ID のルールを作成または更新し、子条件を全置換する。
	// 作成または更新と子条件は 1 つのトランザクションで確定する。
	// 同じ tx で、Create / Update と同じ site の ruler 入力の版を 1 進める。
	// 同じ新しい ID への同時の取り込みは 1 本だけが作成し、負けた側は更新になるか ErrConflict を返す。
	// 検査: 「EPGStation import uses stable identity atomically」、版の前進は「writes advance ruler input revisions」。
	ImportEPGStationRule(ctx context.Context, epgstationRuleID int64, in RuleInput) (created bool, err error)
}

// RuleInputValues は、ルール入力の非 nullable な列に適用する業務上の既定値と正規化結果である。
// Metadata は nil にならない。SQL 型への変換と、Metadata を JSON にする処理は、方言ごとの adapter が行う。
type RuleInputValues struct {
	Description      string
	Enabled          bool
	Priority         int32
	DedupeEnabled    bool
	KeepOriginal     string
	EncodeProfiles   []string
	FilenameTemplate string
	Metadata         map[string]any
}

// NormalizeRuleInput は、ルール入力に、両 DB adapter に共通する既定値を当て、値を正規化する。
// Metadata は、省略したときと nil の map を渡したときは空の map にし、それ以外は入力の map をそのまま使う。
func NormalizeRuleInput(in RuleInput) RuleInputValues {
	values := RuleInputValues{
		Description: "", Enabled: true, Priority: 10, KeepOriginal: "always",
		EncodeProfiles: CanonicalizeStrings(nil), FilenameTemplate: "", Metadata: map[string]any{},
	}
	if in.Description != nil {
		values.Description = *in.Description
	}
	if in.Enabled != nil {
		values.Enabled = *in.Enabled
	}
	if in.Priority != nil {
		values.Priority = *in.Priority
	}
	if in.DedupeEnabled != nil {
		values.DedupeEnabled = *in.DedupeEnabled
	}
	if in.KeepOriginal != nil {
		values.KeepOriginal = *in.KeepOriginal
	}
	if in.EncodeProfiles != nil {
		values.EncodeProfiles = CanonicalizeStrings(*in.EncodeProfiles)
	}
	if in.FilenameTemplate != nil {
		values.FilenameTemplate = *in.FilenameTemplate
	}
	if in.Metadata != nil && *in.Metadata != nil {
		values.Metadata = *in.Metadata
	}
	return values
}

// CanonicalizeStrings は encode_profiles の入力を保存用の正規形にする。空の値と重複を除き、昇順に並べる。
// 結果は nil にならないので、JSON に直すと必ず配列になる。
func CanonicalizeStrings(values []string) []string {
	out := make([]string, 0, len(values))
	for _, value := range values {
		if value != "" && !slices.Contains(out, value) {
			out = append(out, value)
		}
	}
	slices.Sort(out)
	return out
}
