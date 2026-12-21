// ci-extra-deps: ./cmd/rokuban
// ci-extra-files: Dockerfile Dockerfile.full .dockerignore cmd internal

// Package dockercontext はテストだけを持つ。Dockerfile の Go のビルド層のステージ（backend の FROM の鎖と、その鎖を通る名前付きステージ）が
// 取り込むファイルの集合と、本番バイナリ（cmd/rokuban）のビルド入力が一致することを `go test ./...` で検査する。
//
// 取り込む集合は、Go のビルド層のステージがビルドコンテキストからコピーするパスと、`.dockerignore` から求める。
// ビルド入力は、Dockerfile が組む linux/amd64 と linux/arm64 について、CGO_ENABLED=0 の `go list -deps` で数える。
// 見るのは `git ls-files` の追跡ファイルだけである。CI のビルドコンテキストは checkout した作業ツリーなので、
// 追跡していないファイルは入らない。DB は使わない。
package dockercontext

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/moby/patternmatcher"
	"github.com/moby/patternmatcher/ignorefile"
)

// TestBackendContextMatchesBuildInputs は、Go のビルド層のステージが取り込むファイルとビルド入力の差を両方向に報告する。
// 足りない側はイメージの欠落に、余る側は docs やテストだけの変更による Go のビルドのやり直しにつながる。
func TestBackendContextMatchesBuildInputs(t *testing.T) {
	t.Parallel()
	const root = "../.."

	backendSrc, allSrc, fromDests := goBuildContext(t, readFile(t, root+"/Dockerfile"))
	m := ignoreMatcher(t, root+"/.dockerignore")
	files := trackedFiles(t, root)
	// backend のツリーに入るのは鎖のステージがコピーしたものだけなので、欠けの検査はそれで数える。
	// 余りは鎖の外のステージも含めて数える（鎖の外のコピーも docs やテストだけの変更で Go のビルド層を無効にする）。
	copiedBackend := copiedFiles(t, files, m, backendSrc)
	copiedAll := copiedFiles(t, files, m, allSrc)

	inputs := buildInputs(t, root, fromDests)

	for _, want := range []string{"cmd/rokuban/main.go", "web/embed.go"} {
		if !inputs[want] {
			t.Fatalf("ビルド入力に %s が無い。go list の出力の読み方が壊れていないかを確かめる。", want)
		}
	}
	for _, dir := range []string{"internal/db/migrations/", "internal/mysqldb/migrations/"} {
		found := false
		for k := range inputs {
			if strings.HasPrefix(k, dir) && strings.HasSuffix(k, ".sql") {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("ビルド入力に %s の SQL が 1 件も無い。go:embed のファイルを数えているかを確かめる。", dir)
		}
	}

	missing := sortedDiff(inputs, copiedBackend)
	extra := sortedDiff(copiedAll, inputs)
	if len(missing) > 0 {
		t.Errorf("本番バイナリのビルド入力が backend の FROM の鎖のステージに入らない（%d 件）。"+
			"鎖のステージの COPY に足すか、.dockerignore から外す。"+
			"外したままでも、go:embed のパターンが残りのファイルに一致すればコンパイルは通り、ファイルの欠けたイメージができる。\n%s",
			len(missing), strings.Join(missing, "\n"))
	}
	if len(extra) > 0 {
		t.Errorf("ビルド入力でないファイルが Go のビルド層のステージに入る（%d 件）。"+
			"このままでは docs やテストだけの変更で Go のビルド層が無効になる。"+
			".dockerignore に足す。テスト専用パッケージなら、そのディレクトリを足す。\n%s",
			len(extra), strings.Join(extra, "\n"))
	}
}

// goBuildContext は Dockerfile の全文 src から、Go のビルド層のステージの COPY と RUN を読み、
// ビルドコンテキストから取り込むパスを、backend の FROM の鎖のステージ（backendSrc）と全 Go ステージ（allSrc）に分けて返す。
// 他のステージからのコピー先は fromDests に返す。
// Go のビルド層のステージは、backend の FROM の鎖に含まれるステージと、その鎖を通る名前付きステージである。
// frontend や最終段は鎖が交わらないので入らない。
// 読めない形（JSON 形式、グロブ、--from 以外のフラグ）と ADD、ビルドコンテキストの bind マウント（別ステージからでない bind）があれば失敗する。
// 取り込む範囲を読み落としたまま通さないためである。
func goBuildContext(t *testing.T, src string) (backendSrc, allSrc, fromDests []string) {
	t.Helper()
	stages := dockerStages(src)
	if _, ok := stages["backend"]; !ok {
		t.Fatalf("Dockerfile に backend ステージが無い。")
	}
	backendChain := map[string]bool{}
	for _, n := range chainOf(t, stages, "backend") {
		backendChain[n] = true
	}

	names := make([]string, 0, len(stages))
	for n := range stages {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, name := range names {
		chain := chainOf(t, stages, name)
		if !anyIn(chain, backendChain) {
			continue
		}
		s, f := stageContext(t, stages[name].lines, backendChain[name])
		allSrc = append(allSrc, s...)
		if backendChain[name] {
			backendSrc = append(backendSrc, s...)
		}
		fromDests = append(fromDests, f...)
	}
	return backendSrc, allSrc, fromDests
}

// copiedFiles は追跡ファイルのうち、dirs のどれかの下にあり .dockerignore で外れないものを集める。
func copiedFiles(t *testing.T, files []string, m *patternmatcher.PatternMatcher, dirs []string) map[string]bool {
	t.Helper()
	copied := map[string]bool{}
	for _, f := range files {
		if !underAny(f, dirs) {
			continue
		}
		ignored, err := m.MatchesOrParentMatches(f)
		if err != nil {
			t.Fatalf(".dockerignore を %s に当てられない: %v", f, err)
		}
		if !ignored {
			copied[f] = true
		}
	}
	return copied
}

// stageContext は Go のビルド層のステージ 1 つの行から、取り込むパスと他のステージからのコピー先を返す。
// inBackend は、そのステージが backend の FROM の鎖にあるかを表す。鎖の外のステージの COPY --from は、
// backend のツリーに入らないので無視する（例: backend-deps が backend-deplist から /deps.txt を取る）。
func stageContext(t *testing.T, lines []string, inBackend bool) (sources, fromDests []string) {
	t.Helper()
	unreadable := func(line string) {
		t.Helper()
		t.Fatalf("Go のビルド層のステージの %q を読めない。"+
			"この形を使うなら、取り込む範囲を読めるようにこのテストも直す。", line)
	}
	clean := func(p string) string {
		return path.Clean(strings.TrimPrefix(p, "./"))
	}

	for _, line := range lines {
		fields := strings.Fields(line)
		switch strings.ToUpper(fields[0]) {
		case "ADD":
			unreadable(line)
		case "RUN":
			for _, f := range fields[1:] {
				if !strings.HasPrefix(f, "--") {
					break
				}
				if !strings.HasPrefix(f, "--mount=") {
					continue
				}
				if mountReadsContext(strings.TrimPrefix(f, "--mount=")) {
					unreadable(line)
				}
			}
		case "COPY":
			args := fields[1:]
			fromStage := false
			for len(args) > 0 && strings.HasPrefix(args[0], "--") {
				if !strings.HasPrefix(args[0], "--from=") {
					unreadable(line)
				}
				fromStage = true
				args = args[1:]
			}
			if len(args) < 2 || strings.HasPrefix(args[0], "[") {
				unreadable(line)
			}
			dst := args[len(args)-1]
			srcs := args[:len(args)-1]
			if fromStage {
				if !inBackend {
					continue
				}
				if strings.HasPrefix(dst, "/") {
					unreadable(line)
				}
				fromDests = append(fromDests, clean(dst))
				continue
			}
			for _, s := range srcs {
				if strings.ContainsAny(s, "*?[") {
					unreadable(line)
				}
				sources = append(sources, clean(s))
			}
		}
	}
	return sources, fromDests
}

// mountReadsContext は RUN の --mount の値（カンマ区切り）が、ビルドコンテキストを読む bind かを返す。
// type の既定は bind である（Dockerfile reference）。キーと type の値は大文字小文字を区別しない。
// from= は値が空でないときだけ別ステージからの bind になる。
func mountReadsContext(opts string) bool {
	typ, from := "bind", ""
	for _, kv := range strings.Split(opts, ",") {
		k, v, _ := strings.Cut(kv, "=")
		switch strings.ToLower(k) {
		case "type":
			typ = strings.ToLower(v)
		case "from":
			from = v
		}
	}
	return typ == "bind" && from == ""
}

// anyIn は names のどれかが set に含まれるかを返す。
func anyIn(names []string, set map[string]bool) bool {
	for _, n := range names {
		if set[n] {
			return true
		}
	}
	return false
}

// dockerStage は Dockerfile のステージ 1 つについて、元（FROM の後の語）と行を持つ。
type dockerStage struct {
	base  string
	lines []string
}

// dockerStages は Dockerfile の全文 src を FROM ごとのステージに分け、AS の名前で引ける形で返す。
// 名前の無いステージは FROM で参照できないので返さない。
func dockerStages(src string) map[string]*dockerStage {
	stages := map[string]*dockerStage{}
	var cur *dockerStage
	for _, line := range logicalLines(src) {
		fields := strings.Fields(line)
		if strings.ToUpper(fields[0]) == "FROM" {
			args := fields[1:]
			for len(args) > 0 && strings.HasPrefix(args[0], "--") {
				args = args[1:]
			}
			cur = &dockerStage{}
			if len(args) > 0 {
				cur.base = args[0]
			}
			for i := 0; i+1 < len(fields); i++ {
				if strings.EqualFold(fields[i], "AS") {
					stages[fields[i+1]] = cur
					break
				}
			}
			continue
		}
		if cur != nil {
			cur.lines = append(cur.lines, line)
		}
	}
	return stages
}

// chainOf は name のステージから FROM の元をたどり、通ったステージ名を先頭から返す。
// 元が Dockerfile 内の名前付きステージでなくなったところで止まる。FROM の元が循環して同じステージを 2 回通ったら失敗する。
func chainOf(t *testing.T, stages map[string]*dockerStage, name string) []string {
	t.Helper()
	var out []string
	visited := map[string]bool{}
	for {
		if visited[name] {
			t.Fatalf("ステージ %s を 2 回たどった。FROM の元が循環している。", name)
		}
		visited[name] = true
		out = append(out, name)
		st, ok := stages[name]
		if !ok {
			return out
		}
		if _, ok := stages[st.base]; !ok {
			return out
		}
		name = st.base
	}
}

func logicalLines(src string) []string {
	var out []string
	var cur strings.Builder
	for _, raw := range strings.Split(src, "\n") {
		t := strings.TrimSpace(raw)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		if strings.HasSuffix(t, `\`) {
			cur.WriteString(strings.TrimSpace(strings.TrimSuffix(t, `\`)) + " ")
			continue
		}
		cur.WriteString(t)
		out = append(out, cur.String())
		cur.Reset()
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}

// ignoreMatcher は .dockerignore のパターンを moby/patternmatcher で読む。
func ignoreMatcher(t *testing.T, name string) *patternmatcher.PatternMatcher {
	t.Helper()
	f, err := os.Open(name)
	if err != nil {
		t.Fatalf("%s を読めない: %v", name, err)
	}
	defer func() { _ = f.Close() }()
	patterns, err := ignorefile.ReadAll(f)
	if err != nil {
		t.Fatalf(".dockerignore を解釈できない: %v", err)
	}
	pm, err := patternmatcher.New(patterns)
	if err != nil {
		t.Fatalf(".dockerignore を解釈できない: %v", err)
	}
	return pm
}

// trackedFiles は root の追跡ファイルを、リポジトリのルートからの相対パスで返す。
func trackedFiles(t *testing.T, root string) []string {
	t.Helper()
	cmd := exec.Command("git", "ls-files", "-z")
	cmd.Dir = root
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git ls-files が失敗した: %v\n%s", err, stderr.String())
	}
	var files []string
	for _, f := range strings.Split(string(out), "\x00") {
		if f != "" {
			files = append(files, f)
		}
	}
	return files
}

// buildInputs は Dockerfile が組む各 GOARCH について、本番バイナリのビルド入力を集める。
// ビルド入力はこのモジュールのパッケージのソースと go:embed のファイルに、go.mod と go.sum を加えたものである。
// 他のステージからのコピー先の下にあるファイルは、ビルドコンテキストから取り込まないので除く。
func buildInputs(t *testing.T, root string, fromDests []string) map[string]bool {
	t.Helper()
	type listedPackage struct {
		ImportPath string
		Dir        string
		Module     *struct {
			Main bool
			Dir  string
		}
		Error *struct {
			Err string
		}
		GoFiles      []string
		CgoFiles     []string
		CFiles       []string
		CXXFiles     []string
		MFiles       []string
		HFiles       []string
		FFiles       []string
		SFiles       []string
		SwigFiles    []string
		SwigCXXFiles []string
		SysoFiles    []string
		EmbedFiles   []string
	}

	inputs := map[string]bool{"go.mod": true, "go.sum": true}
	for _, arch := range []string{"amd64", "arm64"} {
		cmd := exec.Command("go", "list", "-deps", "-json", "./cmd/rokuban")
		cmd.Dir = root
		cmd.Env = append(os.Environ(), "GOOS=linux", "GOARCH="+arch, "CGO_ENABLED=0")
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("GOARCH=%s の go list が失敗した: %v\n%s", arch, err, stderr.String())
		}

		dec := json.NewDecoder(bytes.NewReader(out))
		for {
			var p listedPackage
			err := dec.Decode(&p)
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatalf("go list の出力を解釈できない: %v", err)
			}
			if p.Error != nil {
				t.Fatalf("go list が %s のエラーを返した: %s", p.ImportPath, p.Error.Err)
			}
			if p.Module == nil || !p.Module.Main {
				continue
			}
			for _, list := range [][]string{
				p.GoFiles, p.CgoFiles, p.CFiles, p.CXXFiles, p.MFiles, p.HFiles,
				p.FFiles, p.SFiles, p.SwigFiles, p.SwigCXXFiles, p.SysoFiles, p.EmbedFiles,
			} {
				for _, f := range list {
					abs := filepath.Join(p.Dir, f)
					rel, err := filepath.Rel(p.Module.Dir, abs)
					if err != nil {
						t.Fatalf("%s を相対パスにできない: %v", abs, err)
					}
					rel = filepath.ToSlash(rel)
					if underAny(rel, fromDests) {
						continue
					}
					inputs[rel] = true
				}
			}
		}
	}
	return inputs
}

func readFile(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("%s を読めない: %v", name, err)
	}
	return string(b)
}

func underAny(f string, dirs []string) bool {
	for _, d := range dirs {
		if d == "." || f == d || strings.HasPrefix(f, d+"/") {
			return true
		}
	}
	return false
}

func sortedDiff(a, b map[string]bool) []string {
	var out []string
	for k := range a {
		if !b[k] {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}
