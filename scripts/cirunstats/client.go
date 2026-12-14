package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// client は GitHub の REST API を読むだけの client。
type client struct {
	httpClient *http.Client
	apiURL     string
	repo       string
	token      string
}

func (c *client) get(ctx context.Context, p string, q url.Values, v any) error {
	u := c.apiURL + "/repos/" + c.repo + p
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: HTTP %d", p, resp.StatusCode)
	}
	return json.NewDecoder(resp.Body).Decode(v)
}

// pages は 1 ページ 100 件で、返った件数が 100 未満になるまで読む。--paginate の打ち切りに頼らないため、ページ番号で数える。
func pages[T any](ctx context.Context, c *client, p string, q url.Values, field func(*pageBody[T]) []T) ([]T, error) {
	var all []T
	for page := 1; ; page++ {
		qq := url.Values{}
		for k, v := range q {
			qq[k] = v
		}
		qq.Set("per_page", "100")
		qq.Set("page", strconv.Itoa(page))
		var body pageBody[T]
		if err := c.get(ctx, p, qq, &body); err != nil {
			return nil, err
		}
		items := field(&body)
		all = append(all, items...)
		if len(items) < 100 {
			return all, nil
		}
	}
}

type pageBody[T any] struct {
	Jobs         []T `json:"jobs"`
	CheckRuns    []T `json:"check_runs"`
	WorkflowRuns []T `json:"workflow_runs"`
}

// requiredChecks はブランチに掛かるルールのうち required_status_checks の context を返す。
func (c *client) requiredChecks(ctx context.Context, branch string) ([]string, error) {
	var rules []struct {
		Type       string `json:"type"`
		Parameters struct {
			RequiredStatusChecks []struct {
				Context string `json:"context"`
			} `json:"required_status_checks"`
		} `json:"parameters"`
	}
	if err := c.get(ctx, "/rules/branches/"+url.PathEscape(branch), nil, &rules); err != nil {
		return nil, err
	}
	var out []string
	seen := map[string]bool{}
	for _, r := range rules {
		if r.Type != "required_status_checks" {
			continue
		}
		for _, ch := range r.Parameters.RequiredStatusChecks {
			if !seen[ch.Context] {
				seen[ch.Context] = true
				out = append(out, ch.Context)
			}
		}
	}
	return out, nil
}

// listRuns は workflow の完了した run を新しい順に limit 件返す。
func (c *client) listRuns(ctx context.Context, workflow, branch, event string, limit int) ([]int64, error) {
	var ids []int64
	for page := 1; len(ids) < limit; page++ {
		q := url.Values{"status": {"completed"}, "per_page": {"100"}, "page": {strconv.Itoa(page)}}
		if branch != "" {
			q.Set("branch", branch)
		}
		if event != "" {
			q.Set("event", event)
		}
		var body pageBody[workflowRun]
		if err := c.get(ctx, "/actions/workflows/"+url.PathEscape(workflow)+"/runs", q, &body); err != nil {
			return nil, err
		}
		for _, r := range body.WorkflowRuns {
			if len(ids) < limit {
				ids = append(ids, r.ID)
			}
		}
		if len(body.WorkflowRuns) < 100 {
			break
		}
	}
	return ids, nil
}

// fetchRun は run・最新の試行のジョブ・head の check run・変えたファイルを読む。
func (c *client) fetchRun(ctx context.Context, id int64) (runInput, error) {
	var in runInput
	if err := c.get(ctx, "/actions/runs/"+strconv.FormatInt(id, 10), nil, &in.Run); err != nil {
		return in, err
	}
	var err error
	in.Jobs, err = pages(ctx, c, "/actions/runs/"+strconv.FormatInt(id, 10)+"/jobs", url.Values{"filter": {"latest"}},
		func(b *pageBody[job]) []job { return b.Jobs })
	if err != nil {
		return in, err
	}
	in.Checks, err = pages(ctx, c, "/commits/"+in.Run.HeadSHA+"/check-runs", url.Values{"filter": {"latest"}},
		func(b *pageBody[checkRun]) []checkRun { return b.CheckRuns })
	if err != nil {
		return in, err
	}
	in.Files, err = c.changedFiles(ctx, in.Run)
	return in, err
}

type changedFile struct {
	Filename string `json:"filename"`
}

// changedFiles は PR の run なら PR のファイル、push の run なら head の commit のファイルを返す。
// main は squash merge なので、push の head の commit は取り込んだ PR の変更全体になる。
func (c *client) changedFiles(ctx context.Context, r workflowRun) ([]string, error) {
	var files []changedFile
	var err error
	switch {
	case r.Event == "pull_request" && len(r.PullRequests) > 0:
		files, err = c.pullFiles(ctx, r.PullRequests[0].Number)
	case r.Event == "pull_request":
		// base が既定のブランチでない PR（積み上げた PR）では、run の pull_requests が空になる。head のブランチで探す。
		n, ok, perr := c.pullByHead(ctx, r)
		if perr != nil || !ok {
			return nil, perr
		}
		files, err = c.pullFiles(ctx, n)
	default:
		var commit struct {
			Files []changedFile `json:"files"`
		}
		err = c.get(ctx, "/commits/"+r.HeadSHA, nil, &commit)
		files = commit.Files
	}
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(files))
	for _, f := range files {
		out = append(out, f.Filename)
	}
	return out, nil
}

// pullFiles は PR のファイルの一覧を読む。この API は配列をそのまま返すので pages を使わない。
func (c *client) pullFiles(ctx context.Context, number int) ([]changedFile, error) {
	var all []changedFile
	for page := 1; ; page++ {
		var items []changedFile
		q := url.Values{"per_page": {"100"}, "page": {strconv.Itoa(page)}}
		if err := c.get(ctx, "/pulls/"+strconv.Itoa(number)+"/files", q, &items); err != nil {
			return nil, err
		}
		all = append(all, items...)
		if len(items) < 100 {
			return all, nil
		}
	}
}

// pullByHead は run の head のブランチの PR を探す。head の commit が一致する PR を優先し、無ければ最初の PR を返す。
func (c *client) pullByHead(ctx context.Context, r workflowRun) (int, bool, error) {
	owner, _, _ := strings.Cut(c.repo, "/")
	var pulls []struct {
		Number int `json:"number"`
		Head   struct {
			SHA string `json:"sha"`
		} `json:"head"`
	}
	q := url.Values{"head": {owner + ":" + r.HeadBranch}, "state": {"all"}, "per_page": {"100"}}
	if err := c.get(ctx, "/pulls", q, &pulls); err != nil {
		return 0, false, err
	}
	for _, p := range pulls {
		if p.Head.SHA == r.HeadSHA {
			return p.Number, true, nil
		}
	}
	if len(pulls) > 0 {
		return pulls[0].Number, true, nil
	}
	return 0, false, nil
}
