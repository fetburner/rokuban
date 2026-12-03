// Command gocacheprune は、main の Go の build キャッシュ（actions/cache の entry）を、
// lane と slot の組ごとに最新の世代だけ残して消す。ci.yml の go-build-cache-prune ジョブが main への push で実行する。
//
// 対象のキーは次の形で、ci.yml の各ジョブの restore と save が作る。
//
//	rokuban-go-build-<lane>-<runner.os>-<runner.arch>-<GOOS>-<GOARCH>-<GOVERSION>-<slot>-<依存のハッシュ>-<run_number>
//
// lane は用途（race・e2e・mysql・s3fixture）、slot は shard の番号か all。どの部分も - を含まない。
// 世代は末尾の run_number を数として比べ、作成時刻では比べない。続けて push された main の run では、
// 後の run が先に保存を終えることがあるため。
// 依存のハッシュと Go の版は、残す判定に使わない。restore-keys は一致した中で最も新しく作られた entry を選ぶので、
// 前の世代が選ばれるのは、Go の版が main より古い PR だけになるため。
// 形に合わないキーと、main 以外の ref の entry は消さない。
//
// 環境変数 GITHUB_REPOSITORY・GITHUB_API_URL・GH_TOKEN を読む。GH_TOKEN には actions: write が要る。
// 削除に失敗した entry があっても残りの削除を続け、最後に終了コード 1 で終わる。
//
// 使い方:
//
//	go run ./scripts/gocacheprune
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// keyPrefix は片付けの対象にするキャッシュのキーの接頭辞。
const keyPrefix = "rokuban-go-build-"

// mainRef は片付けの対象にする ref。PR の ref の entry は消さない。
const mainRef = "refs/heads/main"

// cacheEntry は GitHub の Actions cache の一覧の 1 件。
type cacheEntry struct {
	ID  int64  `json:"id"`
	Ref string `json:"ref"`
	Key string `json:"key"`
}

func main() {
	repo := os.Getenv("GITHUB_REPOSITORY")
	token := os.Getenv("GH_TOKEN")
	if repo == "" || token == "" {
		fmt.Fprintln(os.Stderr, "gocacheprune: GITHUB_REPOSITORY と GH_TOKEN を設定してください")
		os.Exit(1)
	}
	apiURL := os.Getenv("GITHUB_API_URL")
	if apiURL == "" {
		apiURL = "https://api.github.com"
	}
	apiURL = strings.TrimSuffix(apiURL, "/")
	c := client{httpClient: &http.Client{Timeout: 30 * time.Second}, apiURL: apiURL, repo: repo, token: token}
	if err := run(context.Background(), c, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "gocacheprune:", err)
		os.Exit(1)
	}
}

// generationKey は、キーから lane と slot の組と世代（run_number）を読む。形に合わなければ ok が false になる。
func generationKey(key string) (group string, generation int64, ok bool) {
	rest, found := strings.CutPrefix(key, keyPrefix)
	if !found {
		return "", 0, false
	}
	parts := strings.Split(rest, "-")
	if len(parts) != 9 {
		return "", 0, false
	}
	for _, p := range parts {
		if p == "" {
			return "", 0, false
		}
	}
	run := parts[8]
	for _, r := range run {
		if r < '0' || r > '9' {
			return "", 0, false
		}
	}
	n, err := strconv.ParseInt(run, 10, 64)
	if err != nil {
		return "", 0, false
	}
	return parts[0] + "/" + parts[6], n, true
}

// staleEntries は、消してよい entry を返す。main の ref の entry のうち、キーが keyPrefix から始まって形に合うものだけを
// lane と slot の組に分ける。組ごとに世代の最も大きい 1 件を残し、それ以外を返す。
func staleEntries(entries []cacheEntry) []cacheEntry {
	type candidate struct {
		entry cacheEntry
		group string
		gen   int64
	}
	var cands []candidate
	for _, e := range entries {
		if e.Ref != mainRef {
			continue
		}
		group, gen, ok := generationKey(e.Key)
		if !ok {
			continue
		}
		cands = append(cands, candidate{entry: e, group: group, gen: gen})
	}
	keep := map[string]candidate{}
	for _, c := range cands {
		k, ok := keep[c.group]
		if !ok || c.gen > k.gen || (c.gen == k.gen && c.entry.ID > k.entry.ID) {
			keep[c.group] = c
		}
	}
	var stale []cacheEntry
	for _, c := range cands {
		if keep[c.group].entry.ID != c.entry.ID {
			stale = append(stale, c.entry)
		}
	}
	sort.Slice(stale, func(i, j int) bool { return stale[i].ID < stale[j].ID })
	return stale
}

// client は GitHub の Actions cache の REST API を呼ぶ。
type client struct {
	httpClient *http.Client
	apiURL     string
	repo       string
	token      string
}

// list は、main の ref の entry のうち、キーが keyPrefix から始まるものを全ページ読んで返す。
func (c client) list(ctx context.Context) ([]cacheEntry, error) {
	var all []cacheEntry
	for page := 1; ; page++ {
		caches, err := c.listPage(ctx, page)
		if err != nil {
			return nil, fmt.Errorf("一覧の取得（page %d）: %w", page, err)
		}
		all = append(all, caches...)
		if len(caches) < 100 {
			return all, nil
		}
	}
}

func (c client) listPage(ctx context.Context, page int) ([]cacheEntry, error) {
	q := url.Values{}
	q.Set("key", keyPrefix)
	q.Set("ref", mainRef)
	q.Set("per_page", "100")
	q.Set("page", strconv.Itoa(page))
	resp, err := c.do(ctx, http.MethodGet, c.apiURL+"/repos/"+c.repo+"/actions/caches?"+q.Encode())
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var body struct {
		ActionsCaches []cacheEntry `json:"actions_caches"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, err
	}
	return body.ActionsCaches, nil
}

func (c client) do(ctx context.Context, method, u string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	return c.httpClient.Do(req)
}

// remove は entry を ID で消す。既に無い（404）ときは成功として扱う。
func (c client) remove(ctx context.Context, id int64) error {
	resp, err := c.do(ctx, http.MethodDelete, c.apiURL+"/repos/"+c.repo+"/actions/caches/"+strconv.FormatInt(id, 10))
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusNoContent || resp.StatusCode == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("HTTP %d", resp.StatusCode)
}

// run は一覧を読み、staleEntries が返した entry を消す。削除に失敗しても残りの削除を続け、失敗はまとめて最後に返す。
func run(ctx context.Context, c client, out io.Writer) error {
	entries, err := c.list(ctx)
	if err != nil {
		return err
	}
	var errs []error
	deleted := 0
	for _, e := range staleEntries(entries) {
		if err := c.remove(ctx, e.ID); err != nil {
			errs = append(errs, fmt.Errorf("削除（id %d）: %w", e.ID, err))
			continue
		}
		_, _ = fmt.Fprintf(out, "消した: %s\n", e.Key)
		deleted++
	}
	_, _ = fmt.Fprintf(out, "rokuban-go-build- の entry %d 件のうち %d 件を消した\n", len(entries), deleted)
	return errors.Join(errs...)
}
