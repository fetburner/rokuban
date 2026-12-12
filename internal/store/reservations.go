package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/fetburner/rokuban/internal/reservation"
)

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
	// ListReservationsWithoutSeries は ListReservations と同じ予約を同じ値で返すが、実効シリーズを評価せず、
	// 返す行の Series は常に nil である。EPG と分類ルールを読まないので、予約画面が日付表示で使う。
	// 並びと並びの契約は ListReservations と同じ。
	// 検査: 「list reservations without series matches the full list except series」
	// （ListReservations と同じ集合・同じ値で、Series だけが nil であること）。
	ListReservationsWithoutSeries(ctx context.Context) ([]ReservationDetails, error)
	// ListOverlaps は、EPG 射影の番組の放送時間帯と重なる、同じ site の予約の候補を返す。
	// 判定は半開区間で、予約の終了が対象の開始と同時のもの、予約の開始が対象の終了と同時のものは含まない。
	// 対象自身と欠測除外済みの予約は含まない。並びは契約しない。
	// skip の判定は実効値が要るので呼び出し側が行う。射影に番組が無ければ ErrNotFound を返す。
	// 検査: 「reservation reads return details and overlaps」（重なりの候補が上書きつきで返ること）、
	// 「list overlaps uses half-open windows and excludes self and missing events」（半開区間・自己・欠測・別 site の除外）、
	// 「list overlaps rejects a program outside the projection」（ErrNotFound）。
	ListOverlaps(ctx context.Context, site string, programID int64) ([]ReservationOverlap, error)
}
