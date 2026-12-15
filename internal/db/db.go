package db

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/config"
)

// defaultAPIStatementTimeout は cfg.APIStatementTimeout が未指定（0）のときに
// api ロールを含むプロセスへ適用する statement_timeout（issue #90）。
// 世帯スケールの通常クエリを十分に上回りつつ、インデックス漏れ等による
// 暴走クエリを打ち切れる値として選んである。
const defaultAPIStatementTimeout = 30 * time.Second

// roleConnBudget はロールごとにこのプロセスが必要とする最大コネクション数の目安
// （**束縛サイトが 1 つの場合の値**。2 サイト以上では perSiteConnBudget が
// 上乗せする。issue #532: 1 プロセスが N site を束縛できるようになったため）。
// db.max_conns が未指定のとき、プロセスが担う roles の合計（+ 上乗せ分）を
// pgxpool.Config.MaxConns の既定値として使う（issue #90、docs/operations.md §3）。
//
// 根拠（世帯スケール。数値は保守的な上限であり、実測に基づくチューニングは運用開始後に行う）:
//   - api (12): HTTP リクエストの同時実行に応じる 10 本に、棚の写しを作り直すループ
//     （internal/shelfsnapshot）が専有する apiShelfSnapshotConns 本を足した値。SSE 配送は
//     notifier が別に持つ。10 本はブラウザの複数タブ・同時操作を吸収する余裕を見た値
//   - worker (9): River の LISTEN 用に 1 本を保持し続け、マウントした FS 置き場 1 つぶんの
//     転送 advisory lock 用に 1 本を専有し、残りはジョブ claim・進捗書き込み・
//     `/metrics` のバックログクエリ等に使う。2 つ目以降の置き場は perStoreConnBudget が
//     置き場ごとに workerPerStoreConns を上乗せする。値は実測に基づかない
//   - watcher (3): 1 site ぶんのリーダー選出の advisory lock 用に 1 本を保持し
//     続け、record 処理の短いクエリが散発する。2 site 目以降は site ごとに
//     goroutine + advisory lock を持つため（cmd/rokuban/server.go の watcher
//     ループ）、perSiteConnBudget が watcher あたり watcherPerSiteConns を上乗せする
//   - notifier (3): LISTEN 用に 1 本を保持し続けるだけ（site 数に依存しない）
//   - streamer (4): バイト転送そのものは DB 接続を保持しない（X-Accel-Redirect か
//     Go のファイル配信）。リクエストごとのメタデータ照会だけで足りる（site 数に依存しない）
var roleConnBudget = map[string]int32{
	"api":      10 + apiShelfSnapshotConns,
	"worker":   workerConnFloor,
	"watcher":  3,
	"notifier": 3,
	"streamer": 4,
}

const (
	// workerConnFloor は worker ロールの予算（roleConnBudget の worker の値）。
	// 従来の 8 に、FS 置き場 1 つぶんの転送 advisory lock（workerPerStoreConns）を足した値で、
	// 実測に基づかない。
	workerConnFloor = 9

	// workerPerStoreConns は、worker がマウントした FS 置き場ごとに見込む
	// コネクション数。転送の queue は置き場ごとに 1 本で、転送中の job が
	// pool から借りた接続のまま advisory lock を保持するため、置き場ごとに 1 本が専有される。
	workerPerStoreConns = 1

	// watcherPerSiteConns は、2 site 目以降の束縛サイトごとに watcher ロールへ
	// 追加で見込むコネクション数（perSiteConnBudget / minRequiredConns が使う）。
	// site ごとに 1 つの advisory lock 用コネクションが追加で専有される
	// （cmd/rokuban/server.go の watcher ループが site ごとに role.RunSingletonWith を
	// 呼ぶ。issue #532）。
	watcherPerSiteConns = 1

	// apiShelfSnapshotConns は、api ロールの棚の写しを作り直すループが専有するコネクション数。
	// リーダー選出の advisory lock に 1 本、作り直しの合図の LISTEN に 1 本を、リーダーである間
	// 保持し続ける。作り直しそのものはさらに 1 本を借りる。ループは PostgreSQL だけで動くが、
	// 予算は方言に依らない表で決めるので MySQL でも数える（ConnBudget）。
	apiShelfSnapshotConns = 2
)

// perSiteConnBudget は、束縛サイトが 2 つ以上のとき roleConnBudget に上乗せする
// コネクション数を返す（1 site 以下は roleConnBudget の値がそのまま 1 site 分の
// 見込みなので上乗せ 0）。
//
// **worker はここに含まれない。** worker の予算は site 数に依存しない
// （置き場の数には依存する。perStoreConnBudget）。
func perSiteConnBudget(roles []string, numSites int) int32 {
	if numSites <= 1 {
		return 0
	}
	extraSites := int32(numSites - 1)
	var per int32
	if slices.Contains(roles, "watcher") {
		per += watcherPerSiteConns
	}
	return per * extraSites
}

// perStoreConnBudget は、worker がマウントした FS 置き場が 2 つ以上のとき
// roleConnBudget に上乗せするコネクション数を返す。1 つぶんは worker の予算
// （workerConnFloor）に入っているので、2 つ目以降だけを足す。
func perStoreConnBudget(roles []string, numStores int) int32 {
	if numStores <= 1 || !slices.Contains(roles, "worker") {
		return 0
	}
	return workerPerStoreConns * int32(numStores-1)
}

// minAutoMaxConns はロール集合から算出した MaxConns の下限。roleConnBudget に
// 無い未知ロールしか渡されたときに合計が 0 になる（=コネクションを 1 本も
// 張れないプールになる）事態を防ぐための安全弁。roleConnBudget の最小値
// （watcher/notifier の 3）を上書きしないよう、それより低い値にしてある。
const minAutoMaxConns = 2

// KnownRoles は internal/db がプールサイジングを知っているロール名の集合を、
// 重複を除いてソート済みで返す。
//
// これは `cmd/rokuban` の allRoles と一致しているべき、権威が 2 箇所に分かれた
// 値である。両者が unexported のままだと「一致している」ことをテストで書けず、
// M4-6 で新しいロールが増えたときに roleConnBudget への追記漏れが静かに素通りする
// （新ロールは自動的に minAutoMaxConns にフォールバックする）。`cmd/rokuban` 側の
// テストで `allRoles` と KnownRoles() の集合が一致することを確認する（issue #90
// レビュー）。
func KnownRoles() []string {
	seen := make(map[string]struct{}, len(roleConnBudget))
	for r := range roleConnBudget {
		seen[r] = struct{}{}
	}
	roles := make([]string, 0, len(seen))
	for r := range seen {
		roles = append(roles, r)
	}
	slices.Sort(roles)
	return roles
}

// NewPool は接続プールを作成し、Ping で疎通確認する。
// 接続失敗を起動時に即検出する (EPGStation#628 の教訓: エラーを握り潰さない)。
//
// roles はこのプロセスが実際に担うロール集合（cmd/rokuban/server.go の
// resolveRoles の戻り値）。プロセスは常に 1 個のプールしか持たない（全ロールが
// それを共有する）ため、「ロール別プール上限」はこの 1 個のプールの MaxConns を
// roles から決めることを指す（issue #90）。cfg.MaxConns が明示されていればそれを
// 優先する。roles が空（rescue/enqueue 等の単発 CLI コマンド）なら
// pgxpool の既定値（max(4, NumCPU)）をそのまま使う。
// `migrate up` を実行せずに起動する既存 DB でも検出するため、プール作成時は全ロールで
// DB の文字分類（正規表現・pg_trgm の日本語対応）を検査する。要件を worker の有無や
// プロセス分割に隠さない。
//
// numSites はこのプロセスが束縛している mirakc サイト数（cmd/rokuban が --sites
// から解決した `bound` の長さ。issue #532）。watcher は site ごとに advisory lock
// 用のコネクションを 1 本専有し続けるため、2 サイト以上の束縛ではこの数を
// pool サイジングに反映する（roleConnBudget / minRequiredConns の
// doc コメント参照）。site 束縛の概念が無い呼び出し元（rescue/enqueue
// 等の単発 CLI コマンド、testutil）は 0 を渡す --- roles が空ならどのみち
// site 数は判定に使われない。
//
// numStores はこのプロセスがマウントしている FS 置き場の数。worker の転送 job は
// 置き場ごとに advisory lock 用の接続を 1 本ずつ専有するので、watcher の site 数と
// 同じ形で pool サイジングに反映する。置き場の概念が無い呼び出し元は 0 を渡す。
func NewPool(ctx context.Context, cfg config.DBConfig, roles []string, numSites, numStores int) (*pgxpool.Pool, error) {
	poolCfg, err := buildPoolConfig(cfg, roles, numSites, numStores)
	if err != nil {
		return nil, err
	}

	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("creating connection pool: %w", err)
	}

	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("connecting to database: %w", err)
	}
	if err := checkLocaleSupport(ctx, pool); err != nil {
		pool.Close()
		return nil, fmt.Errorf("validating database: %w", err)
	}

	return pool, nil
}

type pgxQueryRower interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// checkLocaleSupport は DB の文字分類が日本語を語の文字として扱うかを検査する。
// 正規表現ルール（\w・大文字小文字の無視）・検索・重複排除（pg_trgm の similarity()）が
// 実際に使う挙動を見るので、ロケール名では判定しない（libc / ICU の違いを含めて確かめる）。
// datctype と datlocprovider はエラー文の診断表示だけに使い、判定には使わない。
func checkLocaleSupport(ctx context.Context, db pgxQueryRower) error {
	// similarity() が無い DB を 42883 のエラー文として返すと、ロケールの問題に見える。
	// to_regprocedure は関数が無いと NULL を返すので、エラーを分類せずに有無を判定できる。
	var hasTrgm bool
	if err := db.QueryRow(ctx, `SELECT to_regprocedure('similarity(text,text)') IS NOT NULL`).Scan(&hasTrgm); err != nil {
		return fmt.Errorf("checking pg_trgm availability: %w", err)
	}
	if !hasTrgm {
		return fmt.Errorf("pg_trgm is not installed in this database; run `rokuban migrate up` first")
	}

	var similarity, word, caseless bool
	var ctype, provider string
	// datlocprovider は "char" 型なので ::text で受ける。
	if err := db.QueryRow(ctx, `SELECT
		similarity('録画', '録画') = 1,
		'録画' ~ '^\w+$',
		'ＡＢＣ' ~* 'ａｂｃ',
		(SELECT datctype FROM pg_database WHERE datname = current_database()),
		(SELECT datlocprovider::text FROM pg_database WHERE datname = current_database())`).
		Scan(&similarity, &word, &caseless, &ctype, &provider); err != nil {
		return fmt.Errorf("checking database locale behavior: %w", err)
	}
	var failed []string
	if !similarity {
		failed = append(failed, "pg_trgm similarity('録画', '録画') = 1")
	}
	if !word {
		failed = append(failed, `regex '録画' ~ '^\w+$'`)
	}
	if !caseless {
		failed = append(failed, "case-insensitive regex 'ＡＢＣ' ~* 'ａｂｃ'")
	}
	if len(failed) > 0 {
		return fmt.Errorf("PostgreSQL LC_CTYPE does not classify Japanese and full-width characters as regex search/rules and deduplication require; failed checks: %s; current datctype=%q datlocprovider=%q; recreate the database with a compatible LC_CTYPE (C.UTF-8 is recommended; available locale names depend on the PostgreSQL host)", strings.Join(failed, ", "), ctype, provider)
	}
	return nil
}

// ConnBudget は、プロセスが持つ唯一のプールの上限（接続数）を返す。方言に依らない。
// db.max_conns が正なら、それを roles の最小要件と照合して返す。未指定でも roles があれば
// roles から算出する。どちらも無ければ 0 を返し、呼び出し側のドライバ既定に任せる
// （roles を持たない単発 CLI）。
func ConnBudget(cfg config.DBConfig, roles []string, numSites, numStores int) (int32, error) {
	switch {
	case cfg.MaxConns > 0:
		if min := minRequiredConns(roles, numSites, numStores); int32(cfg.MaxConns) < min {
			return 0, fmt.Errorf(
				"db.max_conns=%d is too small for roles %v bound to %d site(s): at least %d connections are required so that roles holding a "+
					"connection whose release depends on acquiring another one don't starve the "+
					"rest of the process's work out of the single shared pool -- watcher's "+
					"advisory lock (one per bound site), worker's transfer advisory lock (one per mounted fs store), "+
					"worker's/notifier's LISTEN, and api's shelf snapshot advisory lock and LISTEN "+
					"(docs/operations.md §3)",
				cfg.MaxConns, roles, numSites, min)
		}
		return int32(cfg.MaxConns), nil
	case len(roles) > 0:
		return maxConnsForRoles(roles, numSites, numStores), nil
	}
	return 0, nil
}

// buildPoolConfig は NewPool のロジック本体（MaxConns の算出と
// statement_timeout の設定）を、実接続を伴わずにテストできる形で切り出す。
func buildPoolConfig(cfg config.DBConfig, roles []string, numSites, numStores int) (*pgxpool.Config, error) {
	poolCfg, err := pgxpool.ParseConfig(cfg.DSN())
	if err != nil {
		return nil, fmt.Errorf("parsing connection string: %w", err)
	}

	max, err := ConnBudget(cfg, roles, numSites, numStores)
	if err != nil {
		return nil, err
	}
	if max > 0 {
		poolCfg.MaxConns = max
	}

	if slices.Contains(roles, "api") {
		timeout := cfg.APIStatementTimeout
		if timeout <= 0 {
			timeout = defaultAPIStatementTimeout
		}
		// RuntimeParams は接続の起動パケットに乗せる session default。クエリ単位の
		// context timeout ではなく接続そのものに載せることで「付け忘れた 1 本」を
		// 作らない（issue #90 の決定）。
		poolCfg.ConnConfig.RuntimeParams["statement_timeout"] = strconv.FormatInt(timeout.Milliseconds(), 10)
	}

	return poolCfg, nil
}

// maxConnsForRoles は roles から予算の合計（+ 2 サイト目以降の
// perSiteConnBudget の上乗せ）を算出する。
//
// roles は重複除去してから合算する。重複除去しないと同じロールの budget を
// 二重に数えてプール上限が過大になる（issue #90 レビュー）。resolveRoles
// （cmd/rokuban/server.go）が `--roles api,api` を畳むようになった後も、
// ここは多重防御として残す --- db.NewPool の呼び出し元は server だけではない。
func maxConnsForRoles(roles []string, numSites, numStores int) int32 {
	var total int32
	for r := range uniqueRoles(roles) {
		total += roleConnBudget[r]
	}
	total += perSiteConnBudget(roles, numSites)
	total += perStoreConnBudget(roles, numStores)
	if total < minAutoMaxConns {
		total = minAutoMaxConns
	}
	return total
}

// uniqueRoles は roles の重複を除いた集合を返す。
func uniqueRoles(roles []string) map[string]struct{} {
	set := make(map[string]struct{}, len(roles))
	for _, r := range roles {
		set[r] = struct{}{}
	}
	return set
}

// dedicatedConnRoles はプロセスの生存期間中コネクションを 1 本専有し続けるロール
// （1 site 束縛の場合の値。watcher は 2 site 目以降 1 site につき 1 本ずつ
// 追加で専有する。下記 minRequiredConns 参照）。roleConnBudget の doc コメントで
// 裏を取った専有元:
//   - watcher: リーダー選出の排他ロック（PostgreSQL は advisory lock。internal/role.RunSingletonWith
//     が Checkout した接続をリーダーである間保持し続ける）。issue #532
//     で site ごとに goroutine を持つようになったため、束縛サイトの数だけ
//     この専有が増える（cmd/rokuban/server.go の watcher ループ）
//   - worker: River の内部機構の LISTEN（elector と notifier で共有される 1 本。
//     `river@v0.50.0 client.go` の `notifier.New` と `leadership.NewElector` で確認済み）。これは site 数に依存
//     しないプロセス単位の資源なので、site が増えても専有本数は変わらない。
//     もう 1 つは転送 job の advisory lock（マウントした FS 置き場ごとに 1 本。
//     store.StorageTransfer.AcquireTransferSourceBandwidth が pool から借りた接続を転送中保持する）
//   - notifier: ブラウザへの SSE 配送のための LISTEN
//     （internal/notifier.EventHub.Run が保持し続ける。site 数に依存しない）
//
// api の棚の写しのループが専有する接続は apiShelfSnapshotConns で別に数える（minRequiredConns）。
var dedicatedConnRoles = []string{"watcher", "worker", "notifier"}

// minRequiredConns は、明示された db.max_conns がこのロール集合・束縛サイト数に
// とって小さすぎないかを検査するための下限を返す（issue #90 レビュー指摘。
// issue #532 で numSites を追加）。
//
// 数え上げるのは「**解放が別の接続取得に依存する**専有」である:
//
//   - watcher / worker / notifier の恒久専有（dedicatedConnRoles）。watcher は
//     束縛サイトごとに 1 本（2 site 目以降 watcherPerSiteConns ずつ追加）
//   - worker の転送 advisory lock。マウントした FS 置き場ごとに workerPerStoreConns
//
// 専有分だけでプールが埋まると、同じプロセスが行う他の仕事（watcher の record 処理
// クエリ、worker のジョブ claim、/metrics のバックログクエリ等）が「二度と解放
// されないコネクション」を待ち続けて無症状にデッドロックする。そのため専有分の
// 合計に加えて、他の仕事のための余地を最低 1 本要求する。
func minRequiredConns(roles []string, numSites, numStores int) int32 {
	var dedicated int32
	for _, r := range dedicatedConnRoles {
		if slices.Contains(roles, r) {
			dedicated++
		}
	}
	if slices.Contains(roles, "watcher") && numSites > 1 {
		dedicated += watcherPerSiteConns * int32(numSites-1)
	}
	if slices.Contains(roles, "api") {
		dedicated += apiShelfSnapshotConns
	}
	if slices.Contains(roles, "worker") && numStores > 0 {
		dedicated += workerPerStoreConns * int32(numStores)
	}
	return dedicated + 1
}
