package cmdetect

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/fetburner/rokuban/internal/originalformat"
)

// linkCMInput は、CM 検出のツール（JLSE・logoframe）へ渡す入力として、原本への
// symlink を jobDir に作り、そのパスを返す。原本は書き換えない。
//
// ツールは放送 TS を入力に取り、入力のファイル名から出力の名前を作る。そのため、
// 形式の CMDetectInput が放送 TS の入力は、従来どおり input.ts という名前で渡す。
// ツールが読めない形式は、TS の名前で渡さずに originalformat.ErrUnsupported を返す。
// format は原本の形式で、形式は DB に保存しないので、呼び出し側は ingest が
// コミットする形式（originalformat.Committed）を渡す。
func linkCMInput(jobDir, original string, format originalformat.Format) (string, error) {
	if format.CMDetectInput() != originalformat.CMDetectInputBroadcastTS {
		return "", fmt.Errorf("CM detection tools read broadcast TS only, original format %q: %w", format, originalformat.ErrUnsupported)
	}
	inputPath := filepath.Join(jobDir, "input.ts")
	if err := os.Symlink(original, inputPath); err != nil {
		return "", fmt.Errorf("linking original into scratch: %w", err)
	}
	return inputPath, nil
}
