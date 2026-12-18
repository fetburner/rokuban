package cmdetect

import (
	"errors"
	"fmt"
	"testing"

	"github.com/fetburner/rokuban/internal/originalformat"
)

// TestCMFailureState は、失敗した試行の状態と終端の扱いを固定する。
// 形式の未対応（ErrUnsupported）は試行ごとに変わらないので、試行回数が残っていても
// retrying にせず failed で終端する。stage は "setup" のままで、値は増やさない。
// 壊し方: cmFailureState の ErrUnsupported の分岐を外すと、1 回目の失敗が retrying になって落ちる。
func TestCMFailureState(t *testing.T) {
	unsupported := cmFailure("setup", fmt.Errorf("original format: %w", originalformat.ErrUnsupported))
	if stage := cmFailureStage(unsupported); stage == nil || *stage != "setup" {
		t.Fatalf("stage = %v, want setup", stage)
	}
	for _, tt := range []struct {
		name         string
		err          error
		attemptCount int32
		wantState    string
		wantTerminal bool
	}{
		{"unsupported format on the first attempt", unsupported, 1, "failed", true},
		{"unsupported format on the last attempt", unsupported, cmDetectMaxTries, "failed", true},
		{"adoption wait on the first attempt", cmFailure("adopt", errors.New("no adopted logo")), 1, "failed", true},
		{"other setup failure retries", cmFailure("setup", errors.New("creating scratch directory")), 1, "retrying", false},
		{"other failure on the last attempt", cmFailure("probe", errors.New("probing original size")), cmDetectMaxTries, "failed", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			state, terminal := cmFailureState(tt.err, tt.attemptCount)
			if state != tt.wantState || terminal != tt.wantTerminal {
				t.Errorf("cmFailureState() = %q, %v; want %q, %v", state, terminal, tt.wantState, tt.wantTerminal)
			}
		})
	}
}
