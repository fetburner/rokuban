package dockercontext

import (
	"slices"
	"strings"
	"testing"
)

// TestFullImageFinalStageMatchesImage は、Dockerfile.full の最終段が Dockerfile の最終段と同じものを載せることを検査する。
//
// Dockerfile.full は ffmpeg・JLS の層（runtime ステージ）を先に積み、rokuban を最後に載せる。apt の層が
// rokuban のバイナリに依存しないようにするためで、そのぶん Dockerfile の最終段が持つものを書き写している。
// 検査するのは次の 3 つである。
//   - runtime ステージは Dockerfile の最終段と同じ土台から始まり、最初の行は Dockerfile の最終段の最初の行（apt）と同じ
//   - Dockerfile の最終段のコピーは、Dockerfile.full の最終段で同じパスへ app（BASE）からコピーする。--from 以外のオプションも同じにする
//   - Dockerfile の最終段のそれ以外の行（RUN・USER・EXPOSE・ENTRYPOINT など）は、同じ順で Dockerfile.full の最終段にある
func TestFullImageFinalStageMatchesImage(t *testing.T) {
	t.Parallel()
	const root = "../.."
	imageBase, imageLines := finalStage(t, readFile(t, root+"/Dockerfile"))
	fullSrc := readFile(t, root+"/Dockerfile.full")
	fullBase, fullLines := finalStage(t, fullSrc)

	runtime, ok := dockerStages(fullSrc)["runtime"]
	if !ok {
		t.Fatal("Dockerfile.full に runtime ステージが無い")
	}
	if fullBase != "runtime" {
		t.Fatalf("Dockerfile.full の最終段の土台が %q。runtime ステージの上に載せる", fullBase)
	}
	if runtime.base != imageBase {
		t.Errorf("runtime ステージの土台 %q が Dockerfile の最終段の土台 %q と違う", runtime.base, imageBase)
	}
	if len(imageLines) == 0 || len(runtime.lines) == 0 || runtime.lines[0] != imageLines[0] {
		t.Fatalf("runtime ステージの最初の行が Dockerfile の最終段の最初の行と違う\n  runtime: %q\n  image:   %q", first(runtime.lines), first(imageLines))
	}

	var wantCopies, wantOthers []string
	for _, line := range imageLines[1:] {
		fields := strings.Fields(line)
		if strings.EqualFold(fields[0], "COPY") {
			// コピー元は Dockerfile.full では app からになるので比べない。--from 以外のオプション（--chown・--chmod など）は
			// 写した先のファイルの持ち主や権限を変えるので、コピー先と一緒に比べる。
			var opts []string
			for _, f := range fields[1:] {
				if strings.HasPrefix(f, "--") && !strings.HasPrefix(f, "--from=") {
					opts = append(opts, f)
				}
			}
			wantCopies = append(wantCopies, strings.Join(append(opts, fields[len(fields)-1]), " "))
			continue
		}
		wantOthers = append(wantOthers, line)
	}

	var gotCopies, gotOthers []string
	for _, line := range fullLines {
		fields := strings.Fields(line)
		if strings.EqualFold(fields[0], "COPY") {
			n := len(fields)
			if n < 4 || fields[1] != "--from=app" || fields[n-2] != fields[n-1] {
				t.Errorf("Dockerfile.full の最終段のコピーは app から同じパスへ写す形にする: %q", line)
				continue
			}
			opts := slices.Clone(fields[2 : n-2])
			gotCopies = append(gotCopies, strings.Join(append(opts, fields[n-1]), " "))
			continue
		}
		gotOthers = append(gotOthers, line)
	}

	if !slices.Equal(gotCopies, wantCopies) {
		t.Errorf("最終段のコピー（オプションとコピー先）が食い違う\n  Dockerfile.full: %q\n  Dockerfile:      %q", gotCopies, wantCopies)
	}
	if !slices.Equal(gotOthers, wantOthers) {
		t.Errorf("最終段のコピー以外の行が食い違う\n  Dockerfile.full: %q\n  Dockerfile:      %q", gotOthers, wantOthers)
	}
}

// finalStage は Dockerfile の全文 src の最後の FROM の土台（オプションを除いた最初の語）と、その後の行を返す。
func finalStage(t *testing.T, src string) (base string, lines []string) {
	t.Helper()
	found := false
	for _, line := range logicalLines(src) {
		fields := strings.Fields(line)
		if strings.EqualFold(fields[0], "FROM") {
			args := fields[1:]
			for len(args) > 0 && strings.HasPrefix(args[0], "--") {
				args = args[1:]
			}
			if len(args) == 0 {
				t.Fatalf("土台の無い FROM: %q", line)
			}
			base, lines, found = args[0], nil, true
			continue
		}
		if found {
			lines = append(lines, line)
		}
	}
	if !found {
		t.Fatal("FROM が無い")
	}
	return base, lines
}

func first(lines []string) string {
	if len(lines) == 0 {
		return ""
	}
	return lines[0]
}
