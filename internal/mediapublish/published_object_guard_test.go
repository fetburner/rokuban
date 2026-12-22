package mediapublish_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// TestPublishedObjectIsBuiltOnlyByThePublishStep は、本番のコードで store.NewPublishedObject を呼ぶのが
// 公開の手順（internal/mediapublish）だけであることを固定する。値は予約のキーと世代と、Put した
// サイズと SHA-256 をまとめたもので、ほかの場所で作れると Put と違う SHA-256 を公開の tx に渡せてしまう。
//
// 試験（_test.go）と、試験だけが import する契約テストの部品（internal/store/contracttest）は除く。
// 契約テストは Put をしないので、予約した pending から値を作って公開の tx の契約を確かめる。
func TestPublishedObjectIsBuiltOnlyByThePublishStep(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	allowed := []string{"internal/mediapublish/", "internal/store/contracttest/"}
	var violations, allowedCalls []string
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			switch d.Name() {
			case "node_modules", "web", ".git", "testdata":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || !callsNewPublishedObject(call.Fun) {
				return true
			}
			at := fset.Position(call.Pos())
			where := rel + ":" + strconv.Itoa(at.Line)
			if slices.ContainsFunc(allowed, func(prefix string) bool { return strings.HasPrefix(rel, prefix) }) {
				allowedCalls = append(allowedCalls, where)
			} else {
				violations = append(violations, where)
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}
	if len(violations) > 0 {
		t.Errorf("store.NewPublishedObject is called outside the publish step: %v", violations)
	}
	if !slices.ContainsFunc(allowedCalls, func(where string) bool { return strings.HasPrefix(where, "internal/mediapublish/") }) {
		t.Errorf("no call of store.NewPublishedObject found in internal/mediapublish (found %v); the guard would pass vacuously", allowedCalls)
	}
}

func callsNewPublishedObject(fun ast.Expr) bool {
	switch f := fun.(type) {
	case *ast.SelectorExpr:
		return f.Sel.Name == "NewPublishedObject"
	case *ast.Ident:
		return f.Name == "NewPublishedObject"
	}
	return false
}
