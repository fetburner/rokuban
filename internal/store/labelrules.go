package store

import (
	"context"
	"time"
)

// LabelRule は録画のシリーズ分類ルールを表す。
type LabelRule struct {
	ID        int64
	Key       string
	Value     string
	Keyword   string
	Priority  int32
	ValueKey  string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// LabelRules はシリーズ分類ルールを永続化する。
//
// 各メソッドは自身の DB 操作を完了してから返す。Create / Update / Delete は
// それぞれの変更を原子的に commit する。
type LabelRules interface {
	// List は勝者順（priority 降順、id 昇順）でルールを返す。
	List(ctx context.Context) ([]LabelRule, error)
	// Get は id のルールを返す。存在しないときは ErrNotFound を返す。
	Get(ctx context.Context, id int64) (LabelRule, error)
	// Create は指定された内容のルールを作成して返す。
	Create(ctx context.Context, key, value, keyword string, priority int32) (LabelRule, error)
	// Update は id のルールを置き換えて返す。存在しないときは ErrNotFound を返す。
	Update(ctx context.Context, id int64, value, keyword string, priority int32) (LabelRule, error)
	// Delete は id のルールを削除する。存在しないときは ErrNotFound を返す。
	Delete(ctx context.Context, id int64) error
	// SeriesKey は DB の series_key 関数で value を正規化する。キーが作れない場合は nil を返す。
	// 返すキーは LabelRule.ValueKey と同じ規則で正規化される。検査: `RunLabelRules` の「CRUD and series key」。
	SeriesKey(ctx context.Context, value string) (*string, error)
}

// LabelRuleReevaluation は、録画ごとの分類ルールの当たりを全件再評価する。
type LabelRuleReevaluation interface {
	// ReevaluateAll は全録画の当たりを差分適用し、変更した行数を返す。
	// 差分は原子的に適用され、読み手は適用前か適用後の当たりしか見ない。
	// 既に commit 済みの録画も、この再評価で新しいルールの集合に追従する。検査: `RunLabelRules` の「reevaluation applies the committed rule set」。
	// 当たりが変わったときだけ、録画のトピックへ 1 回通知する（契約テストでは未検証）。
	// 同時に実行できる再評価は 1 本だけである。後から始まった再評価は、先に
	// commit されたルールの集合で評価する。
	// コミットの後に、予約一覧の実効シリーズの勝者（予約ごとに持つ値）も全件計算し直して書き直し、予約の無い行を消す。
	// これは読み取りを速くするためだけの値で、書き直しに失敗しても再評価は失敗にしない（返す changed にも数えない）。
	// 検査: `RunRulerPass` の「reservation series follow rule and program changes」と、各 DB の勝者の表のテスト。
	ReevaluateAll(ctx context.Context) (changed int64, err error)
}
