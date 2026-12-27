package store

import (
	"context"
	"encoding/json"
	"time"
)

// RulerProgramIDReuse は program_id の再利用が疑われるスナップショットと射影の時刻を表す。
type RulerProgramIDReuse struct {
	ProgramID         int64
	SnapshotStartAt   time.Time
	ProjectionStartAt time.Time
}

// RulerProgramIntent は ruler が判定に使う番組の意図である。
type RulerProgramIntent struct {
	ProgramID int64
	Action    string
}

// RulerDedupeCandidate は重複排除の評価対象である。
type RulerDedupeCandidate struct {
	ProgramID int64
	RuleID    int64
}

// RulerDedupeMatch は候補に最もよく一致した録画とその類似度である。
type RulerDedupeMatch struct {
	RecordingID int64
	Similarity  float32
}

// RulerDedupe は録画候補に対する重複排除の読み取り契約である。
type RulerDedupe interface {
	// EvaluateDedupe は候補ごとの重複排除結果を返す。now は録画の program_start_at と
	// 比べる時刻（時間窓の起点）で、呼び出し側が渡す。
	//
	// 類似度は pg_trgm の similarity() と同じ値で判定する。これは実装依存ではなく契約で、
	// 実装が別の方式に替わっても同じ入力は同じ判定になる。返り値は候補ごとに最良一致
	// 1 件（同率は録画 ID 昇順）で、マッチ無しの候補はマップに現れない。
	// 抑制元は同じルールの完了済み録画のうち、record 破損・原本の未コミット・現在の内容に
	// 一致する TS の検査で数えた欠損・エラー・未復号のどれも無いものである
	// （docs/recording/ruler.md §3.1「判定規約」）。
	// 検査: 「dedupe uses the configured title similarity」（最良一致、完全一致の類似度 1、
	// 同率の録画 ID 昇順、マッチ無しの候補が現れないこと）、「dedupe time window uses the supplied time」、
	// 「dedupe skips only on complete history」（履歴の状態ごとの判定表）。
	EvaluateDedupe(ctx context.Context, site string, candidates []RulerDedupeCandidate, now time.Time) (map[int64]RulerDedupeMatch, error)
}

// RulerReservationInput は ruler が 1 件の予約へ導出した書き込み値である。
type RulerReservationInput struct {
	ProgramID             int64
	RuleID                *int64
	Base                  json.RawMessage
	DedupMatchRecordingID *int64
	DedupSimilarity       *float32
}

// RulerPassPlan は ruler が 1 サイトについて評価した書き込み計画である。
type RulerPassPlan struct {
	// InputRevision は読み取り開始時に GetRulerInputRevision で観測した入力の版である。
	InputRevision int64
	// SnapshotProgramIDs は射影の最新値へ追従させる予約・意図の番組 ID である。
	SnapshotProgramIDs []int64
	// ExistingProgramIDs は計画を作る前に読んだ既存予約の番組 ID である。
	ExistingProgramIDs  []int64
	Reservations        []RulerReservationInput
	FulfilledProgramIDs []int64
	DeleteProgramIDs    []int64
	// SkipExcludedProgramIDs は DeleteProgramIDs のうち、勝者のルールはあるが、読み取り時の skip 意図で
	// desired から外れた番組 ID である。適用時に released の条件を満たすものだけを消し、残りは
	// 導出削除・撤回猶予・ブレーカーの対象にしない。
	SkipExcludedProgramIDs []int64
	// Now は撤回猶予窓の判定に使う適用時刻である。
	Now               time.Time
	RetractGrace      time.Duration
	MaxDeletesPerPass int
	// BreakerName は削除閾値を超えたとき発動するブレーカー識別子である。
	BreakerName    string
	BreakerTripped bool
}

// RulerPassResult は ApplyPass が commit した書き込みの結果である。
// 呼び出し側は、メトリクスとログをこの結果から commit 後に反映する。
type RulerPassResult struct {
	// InputRevisionChanged は、読み取りの後にルール・EPG・復元で入力が変わり、何も書かなかったことを表す。
	InputRevisionChanged     bool
	Created                  int
	Updated                  int
	UnmaterializedProgramIDs []int64
	FulfilledDeleted         int64
	ReleasedProgramIDs       []int64
	Deleted                  int64
	GraceProtected           int
	BreakerLatched           bool
	BreakerTripped           bool
	NewlyTripped             bool
	BreakerTrippedAt         time.Time
	BreakerSample            BreakerSample
}

// RulerInputBumper は ruler の入力が変わったことを記録する。
//
// ルール・意図・上書きの書き込みと catalog の Restore は、各メソッドの tx の中で版を
// 進める。EPG 同期は予約ドメインの書き込みを持たないので、同期の完了時にこの契約で進める。
// 意図と上書きの書き込みだけは、先に読んだ計画を無効にしない（RulerPass.ApplyPass）。
type RulerInputBumper interface {
	// BumpRulerInputRevision は site の ruler 入力の版を 1 進め、先に読んだ計画を無効にする。
	BumpRulerInputRevision(ctx context.Context, site string) error
}

// RulerPass は ruler が予約の導出と適用に使う永続化契約である。
type RulerPass interface {
	RulerDedupe
	// GetRulerInputRevision は site の ruler 入力の版を返す。版を進めたことがない site は 0 とする。
	GetRulerInputRevision(ctx context.Context, site string) (int64, error)
	// ListEnabled は有効なルール本体を優先度降順、ID 昇順で返す。子条件は含まない。
	ListEnabled(ctx context.Context) ([]Rule, error)
	// ListProgramIDReuses は指定時刻に終了済みスナップショットと射影を比べ、再利用が疑われる番組を返す。
	// 検査: 「program ID reuse detection uses the supplied time」。
	ListProgramIDReuses(ctx context.Context, site string, now time.Time) ([]RulerProgramIDReuse, error)
	// ListProgramIntents は site の番組意図を返す。
	ListProgramIntents(ctx context.Context, site string) ([]RulerProgramIntent, error)
	// ListInvestmentProgramIDs は record 意図または上書きを持つ番組 ID を返す。
	ListInvestmentProgramIDs(ctx context.Context, site string) ([]int64, error)
	// ListFulfilledProgramIDs は原本の取り込みが完了した放送イベントの番組 ID を返す。
	ListFulfilledProgramIDs(ctx context.Context, site string) ([]int64, error)
	// ListReservationProgramIDs は site の既存予約の番組 ID を返す。
	ListReservationProgramIDs(ctx context.Context, site string) ([]int64, error)
	// ListProjectedProgramIDs は指定した番組 ID のうち現在の EPG 射影にあるものを返す。
	ListProjectedProgramIDs(ctx context.Context, site string, programIDs []int64) ([]int64, error)
	// ApplyPass は予約の upsert、fulfilled・released・導出削除、snapshot 追従、必要なブレーカー発動を
	// 1 つのトランザクションで確定する。削除時には現在の program investment を再評価する。
	// 読み取りの後にルール・EPG・復元で入力が変わっていれば、何も書かずに InputRevisionChanged を返す。
	// 予約・スナップショット・ブレーカーのいずれも変わらない。
	// 変わったのが意図か上書きだけなら、計画を確定する。計画はその変更を含まないので、呼び出し側は
	// GetRulerInputRevision で版の違いを見てもう一度評価する。削除の対象と RuleID の無い入力は、
	// 各文の実行時点の投資で絞り直すので、読み取りの後に入った record 意図と上書きの予約は消えず、
	// 投資が取り消された番組は書かない。RuleID のある入力は、後から skip が入っても書く。文の実行から
	// 確定までの間の取り消しは、次の評価に任せる。
	// 発動行の書き込みに失敗したら、削除も含めて巻き戻す。
	// 検査: 「delete rechecks investment after the read」（読んだ後に入った意図で予約を消さない）、
	// 「delete threshold trips breaker and keeps reservations」、「breaker write failure rolls back the pass」、
	// 「stale input revision writes nothing」、「intent writes after the read still commit」、
	// 「investment cancelled after the read creates no reservation」、
	// 「skip cancelled after the read keeps reservations outside the breaker」。
	ApplyPass(ctx context.Context, site string, plan RulerPassPlan) (RulerPassResult, error)
	// PruneEndedSnapshots は site の、指定 cutoff より前に終了した番組スナップショットを削除する。
	// 他の site の行には触れない。その site の評価が行ロックを持ったまま止まっていると、触れた側も
	// 待つためである。
	// 検査: 「snapshot pruning uses the supplied cutoff」、「snapshot pruning leaves other sites」。
	PruneEndedSnapshots(ctx context.Context, site string, before time.Time) (int64, error)
}
