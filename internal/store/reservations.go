package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/fetburner/rokuban/internal/reservation"
)

// ErrStaleReservationPage is returned when the reservation page index changed
// since the first page was read. Callers discard accumulated pages and restart.
var ErrStaleReservationPage = errors.New("reservation page cursor is stale")

const (
	DefaultReservationPageSize = 200
	MaxReservationPageSize     = 200
)

// ReservationPageGrouping selects which summary metadata is derived. Time mode
// does not evaluate effective series classification.
type ReservationPageGrouping string

const (
	ReservationPageGroupingTime   ReservationPageGrouping = "time"
	ReservationPageGroupingSeries ReservationPageGrouping = "series"
)

// ReservationPageKey is the unique keyset boundary for (start_at, site, program_id).
type ReservationPageKey struct {
	StartAt   time.Time
	Site      string
	ProgramID int64
}

// ReservationPageVersion is the compact input fingerprint for page freshness.
// The store hashes it with the rule configuration in series mode.
type ReservationPageVersion struct {
	Member               ReservationPageMember
	ReservationUpdatedAt time.Time
	SnapshotUpdatedAt    time.Time
	IntentUpdatedAt      *time.Time
	OverridesUpdatedAt   *time.Time
	EPGName              *string
	EPGSeriesKey         *string
}

// ReservationPageRuleVersion captures rule inputs used to classify series.
type ReservationPageRuleVersion struct {
	ID         int64
	Key        string
	Value      string
	Keyword    string
	Priority   int32
	ValueKey   *string
	KeywordKey *string
	UpdatedAt  time.Time
}

// ReservationPageMember is the compact first-response projection used to
// preserve exact counts and groups while rich reservation records are paged.
type ReservationPageMember struct {
	Site                  string
	ProgramID             int64
	RuleID                *int64
	Source                string
	State                 string
	Title                 string
	ServiceName           string
	ChannelType           string
	StartAt               time.Time
	DurationMs            int64
	Skip                  bool
	Series                *string
	DedupMatchRecordingID *int64
	DedupSimilarity       *float32
}

// ReservationPageRequest asks for one bounded page. ExpectedRevision is empty
// on the first page and must match the live revision on continuations.
type ReservationPageRequest struct {
	Limit            int
	Grouping         ReservationPageGrouping
	After            *ReservationPageKey
	ExpectedRevision []byte
}

// ReservationPage is one bounded store response. Members and global summary
// fields are returned only on the first page.
type ReservationPage struct {
	Items               []ReservationDetails
	Members             []ReservationPageMember
	TotalCount          int64
	CapacityWindowStart *time.Time
	CapacityWindowEnd   *time.Time
	Next                *ReservationPageKey
	Revision            []byte
}

// ReservationRecord は予約行のうち永続化されている部分。
type ReservationRecord struct {
	Site                  string
	ProgramID             int64
	RuleID                *int64
	Base                  json.RawMessage
	CreatedAt             time.Time
	UpdatedAt             time.Time
	DedupMatchRecordingID *int64
	DedupSimilarity       *float32
}

// ProgramSnapshot は予約の読み取りが使う、番組スナップショットの永続化された値。
type ProgramSnapshot struct {
	Title       string
	StartAt     time.Time
	DurationMs  int64
	ChannelType string
	ServiceName string
}

// ReservationDetails は予約行に、番組スナップショットとユーザー入力（意図・上書き）を結合したもの。
// source・state・実効オプションは含まない。これらは読み取り時に api が導出する。
type ReservationDetails struct {
	Reservation   ReservationRecord
	Snapshot      ProgramSnapshot
	Overrides     json.RawMessage
	IntentAction  *string
	NeverRecorded bool
	Series        *string
}

// ReservationOverlap は重なり判定の対象として返す予約の候補。
type ReservationOverlap struct {
	ProgramID    int64
	Title        string
	StartAt      time.Time
	DurationMs   int64
	Base         json.RawMessage
	Overrides    json.RawMessage
	IntentAction *string
}

// Reservations は利用者の録画意図・オプション上書きの書き込みと、予約の読み取りを担う。
// 書き込みメソッドは 1 メソッド = 1 トランザクションで、返る前に commit する。
//
// PutIntent と PatchOverrides は、同じ (site, programID) に対する書き込み同士を直列化する。
// 直列化は、EPG 射影にある番組と、射影から外れて凍結スナップショットだけが残る番組の
// どちらにも及ぶ。PatchOverrides は、直列化した後の既存の上書きにパッチをマージするので、
// 別フィールドの同時 PATCH は互いの値を消さない。
// 検査: 「concurrent field patches preserve both values」（射影にある番組と凍結スナップショットだけの番組の両方）。
// 版の前進の検査: 「intent and override writes advance the ruler input revision」。
type Reservations interface {
	// PutIntent は番組のスナップショットを確保し、録画意図（record / skip）を書く。
	// 2 つは同じ tx で確定する。射影にも凍結スナップショットにも番組が無ければ ErrNotFound を返す。
	// 同じ tx で、site の ruler 入力の版を 1 進める。
	// 検査: 「intent snapshots projection and rejects missing program」。
	PutIntent(ctx context.Context, site string, programID int64, action string) error
	// DeleteIntent は番組の録画意図を消す。意図が無くても成功する。
	// 同じ tx で、site の ruler 入力の版を 1 進める。
	DeleteIntent(ctx context.Context, site string, programID int64) error
	// PatchOverrides は、直列化した後の既存の上書きと予約の base にパッチをマージし、
	// その実効値を検証して書く。マージ結果が空なら上書きの行を消す。
	// 実効値が不正なら *reservation.InvalidEffectiveOptionsError を、射影にも凍結スナップショットにも
	// 番組が無ければ ErrNotFound を返す。不正なときは上書きも版も変えない。
	// 成功したときは同じ tx で、site の ruler 入力の版を 1 進める。
	// 検査: 「patch rejects a missing program」、「empty overrides delete their row」、
	// 「patch rejects invalid effective options and leaves state unchanged」（実効値の検証と、失敗時に変わらないこと）。
	PatchOverrides(ctx context.Context, site string, programID int64, patch reservation.OverridesPatch) error
	// DeleteOverrides は番組の上書きをすべて消す。行が無くても成功する。
	// 同じ tx で、site の ruler 入力の版を 1 進める。
	DeleteOverrides(ctx context.Context, site string, programID int64) error
	// GetReservation は (site, programID) で予約を詳細つきで返す。無ければ ErrNotFound を返す。
	GetReservation(ctx context.Context, site string, programID int64) (ReservationDetails, error)
	// ListReservations は予約を詳細つきで返す。返す予約は site ごとにまとまり、各 site 内は開始時刻の昇順に並ぶ。
	// site 間の並びは site 名の照合順序に依り、同時刻の並びは決まっていない。どちらも契約しない
	// （docs/data/store-contracts.md「方言に依存しない前提」）。
	// 検査: 「reservation reads return details and overlaps」（詳細の読み取り）、
	// 「list reservations groups by site and orders by start time」（site ごとの連続と開始時刻の昇順）。
	ListReservations(ctx context.Context) ([]ReservationDetails, error)
	// ListReservationsPage は開始時刻・site・program ID 順の bounded keyset page を返す。
	// 初回だけ compact member index と全体件数、容量問い合わせ窓を返し、続きは revision を検証する。
	ListReservationsPage(ctx context.Context, request ReservationPageRequest) (ReservationPage, error)
	// ListOverlaps は、EPG 射影の番組の放送時間帯と重なる、同じ site の予約の候補を返す。
	// 判定は半開区間で、予約の終了が対象の開始と同時のもの、予約の開始が対象の終了と同時のものは含まない。
	// 対象自身と欠測除外済みの予約は含まない。並びは契約しない。
	// skip の判定は実効値が要るので呼び出し側が行う。射影に番組が無ければ ErrNotFound を返す。
	// 検査: 「reservation reads return details and overlaps」（重なりの候補が上書きつきで返ること）、
	// 「list overlaps uses half-open windows and excludes self and missing events」（半開区間・自己・欠測・別 site の除外）、
	// 「list overlaps rejects a program outside the projection」（ErrNotFound）。
	ListOverlaps(ctx context.Context, site string, programID int64) ([]ReservationOverlap, error)
}
