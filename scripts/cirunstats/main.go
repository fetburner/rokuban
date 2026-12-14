// ci-extra-deps: none

// Command cirunstats は、GitHub Actions の CI の run を REST API から読み、run ごとの時間を分けて書く（#2403）。
// CI のジョブには入れず、手元で読むだけの道具にする。計測のために CI の各ジョブへ直列の依存を足さないため。
//
// run ごとに次を分けて出す。
//   - 経過: run の作成から、必須チェックが最後に終わるまで。必須チェックは、この run のジョブ（最新の試行）にあればそれで見る。
//     無い名前（別の workflow の actionlint など）は、その commit の check run のうち、この run の後に始まったもので見る。
//     必須チェックの一覧は、既定ではブランチのルール（required_status_checks）から読む。
//   - 合計 runner 時間: 開始した各ジョブの開始から終了までの和。skip されたジョブは数えない。課金と同じ分単位の切り上げの和も出す。
//   - 最長経路: 最後に終わった必須チェックのジョブから、作成の直前に終わったジョブを順にたどった列。
//     各ジョブの待ち（作成から開始まで）と実行（開始から終了まで）を並べ、待ちの和も出す。経過のうち runner の空きを待った分になる。needs は API から読めないので、
//     「後続のジョブは前のジョブが終わった直後に作られる」ことを使って推定する。
//   - 分類: event（push / pull_request）、run の結果（success / failure / cancelled など）、skip されたジョブの数、
//     変えたファイルの種類（go / web / sql / docs / deps / ci / other）。
//
// 集計は event ごとに、結果が success で必須チェックがすべて終わった、再実行していない run だけを母集団にする。
// 失敗・取消・再実行・必須チェックの欠けた run は件数だけ数え、分位点に混ぜない。分位点は最近傍順位法（nearest-rank）で、
// 標本数と一緒に出す。
//
// 環境変数 GH_TOKEN（無ければ GITHUB_TOKEN）・GITHUB_API_URL を読む。リポジトリは --repo か GITHUB_REPOSITORY。
//
// 使い方:
//
//	go run ./scripts/cirunstats --repo fetburner/rokuban --runs 49172080424,49170849377 --path
//	go run ./scripts/cirunstats --repo fetburner/rokuban --branch main --event push --limit 20
//	go run ./scripts/cirunstats --repo fetburner/rokuban --event pull_request --limit 20 --required test,lint
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

type options struct {
	repo     string
	runIDs   []int64
	branch   string
	event    string
	workflow string
	limit    int
	required []string
	ruleRef  string
	path     bool
	steps    int
}

func main() {
	opts, err := parseFlags(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "cirunstats:", err)
		os.Exit(2)
	}
	token := os.Getenv("GH_TOKEN")
	if token == "" {
		token = os.Getenv("GITHUB_TOKEN")
	}
	apiURL := strings.TrimSuffix(os.Getenv("GITHUB_API_URL"), "/")
	if apiURL == "" {
		apiURL = "https://api.github.com"
	}
	c := &client{httpClient: &http.Client{Timeout: 60 * time.Second}, apiURL: apiURL, repo: opts.repo, token: token}
	if err := run(context.Background(), c, opts, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "cirunstats:", err)
		os.Exit(1)
	}
}

func parseFlags(args []string) (options, error) {
	fs := flag.NewFlagSet("cirunstats", flag.ContinueOnError)
	var o options
	var runs, required string
	fs.StringVar(&o.repo, "repo", os.Getenv("GITHUB_REPOSITORY"), "owner/name")
	fs.StringVar(&runs, "runs", "", "読む run の ID（カンマ区切り）。指定すると一覧の条件は使わない")
	fs.StringVar(&o.branch, "branch", "", "一覧の条件: head のブランチ")
	fs.StringVar(&o.event, "event", "", "一覧の条件: push か pull_request")
	fs.StringVar(&o.workflow, "workflow", "ci.yml", "一覧の条件: workflow のファイル名")
	fs.IntVar(&o.limit, "limit", 20, "一覧から読む完了済みの run の数")
	fs.StringVar(&required, "required", "", "必須チェックの名前（カンマ区切り）。空ならブランチのルールから読む")
	fs.StringVar(&o.ruleRef, "rule-branch", "main", "必須チェックを読むブランチ（PR では base）")
	fs.BoolVar(&o.path, "path", false, "run ごとに最長経路のジョブを書く")
	fs.IntVar(&o.steps, "steps", 0, "最長経路の各ジョブで、長い順に書く step の数（0 なら書かない。--path と使う）")
	if err := fs.Parse(args); err != nil {
		return o, err
	}
	if o.repo == "" {
		return o, errors.New("--repo か GITHUB_REPOSITORY が要る")
	}
	for _, s := range splitList(runs) {
		id, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return o, fmt.Errorf("--runs の %q: %w", s, err)
		}
		o.runIDs = append(o.runIDs, id)
	}
	o.required = splitList(required)
	if len(o.runIDs) == 0 && o.limit <= 0 {
		return o, errors.New("--limit は 1 以上にする")
	}
	return o, nil
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// run は対象の run を読み、run ごとの行と集計を out に書く。
func run(ctx context.Context, c *client, o options, out io.Writer) error {
	required := o.required
	if len(required) == 0 {
		r, err := c.requiredChecks(ctx, o.ruleRef)
		if err != nil {
			return fmt.Errorf("必須チェックの読み込み: %w", err)
		}
		if len(r) == 0 {
			return fmt.Errorf("ブランチ %s のルールに必須チェックが無い。--required で渡す", o.ruleRef)
		}
		required = r
	}
	ids := o.runIDs
	if len(ids) == 0 {
		var err error
		ids, err = c.listRuns(ctx, o.workflow, o.branch, o.event, o.limit)
		if err != nil {
			return fmt.Errorf("run の一覧: %w", err)
		}
	}
	var stats []runStats
	for _, id := range ids {
		in, err := c.fetchRun(ctx, id)
		if err != nil {
			return fmt.Errorf("run %d: %w", id, err)
		}
		stats = append(stats, analyze(in, required))
	}
	writeReport(out, stats, required, o)
	return nil
}
