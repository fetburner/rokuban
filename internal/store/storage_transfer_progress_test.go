package store

import (
	"reflect"
	"testing"
)

// TestPlanTransferProgressLease は、ロックした転送進捗の行から lease の引き継ぎを決める判断の表。
// 期待値はリテラルで書く。入力はスキーマの CHECK（upload_pair・verifying_exclusive）が許す組み合わせにし、
// 例外はその行のコメントに理由を書く。
func TestPlanTransferProgressLease(t *testing.T) {
	uploadStore := "archive"
	emptyUploadStore := ""
	tests := []struct {
		name      string
		input     TransferProgressLeaseInput
		leaseLive bool
		acquired  bool
		want      TransferProgress
	}{
		{
			name: "live lease blocks another owner",
			input: TransferProgressLeaseInput{
				WriterGeneration: 3,
				VerifyingSource:  true,
			},
			leaseLive: true,
			acquired:  false,
		},
		{
			name: "clean handoff resumes the saved upload state",
			input: TransferProgressLeaseInput{
				WriterGeneration: 4,
				HandedOff:        true,
				Offset:           8192,
				HashState:        []byte("saved-hash"),
				UploadStore:      &uploadStore,
				UploadState:      []byte("saved-upload"),
			},
			acquired: true,
			want: TransferProgress{
				WriterGeneration:     4,
				PrevWriterGeneration: 4,
				Resumed:              true,
				Offset:               8192,
				HashState:            []byte("saved-hash"),
				UploadStore:          "archive",
				UploadState:          []byte("saved-upload"),
			},
		},
		{
			name: "clean handoff during source verification resumes the saved position",
			input: TransferProgressLeaseInput{
				WriterGeneration: 5,
				HandedOff:        true,
				Offset:           4096,
				HashState:        []byte("verify-hash"),
				VerifyingSource:  true,
			},
			acquired: true,
			want: TransferProgress{
				WriterGeneration:     5,
				PrevWriterGeneration: 5,
				Resumed:              true,
				Offset:               4096,
				HashState:            []byte("verify-hash"),
				VerifyingSource:      true,
			},
		},
		{
			name: "handed off progress takes precedence over live lease",
			input: TransferProgressLeaseInput{
				WriterGeneration: 2,
				HandedOff:        true,
				Offset:           5,
			},
			leaseLive: true,
			acquired:  true,
			want: TransferProgress{
				WriterGeneration:     2,
				PrevWriterGeneration: 2,
				Resumed:              true,
				Offset:               5,
			},
		},
		{
			name: "non-null empty upload store retains upload state",
			input: TransferProgressLeaseInput{
				WriterGeneration: 7,
				HandedOff:        true,
				UploadStore:      &emptyUploadStore,
				UploadState:      []byte("saved-upload"),
			},
			acquired: true,
			want: TransferProgress{
				WriterGeneration:     7,
				PrevWriterGeneration: 7,
				Resumed:              true,
				UploadState:          []byte("saved-upload"),
			},
		},
		// この組み合わせは両 DB の CHECK（upload_pair）が拒むので DB からは作れない。純関数の nil の分岐を固定するためだけに置く。
		{
			name: "null upload store drops upload state",
			input: TransferProgressLeaseInput{
				WriterGeneration: 8,
				HandedOff:        true,
				UploadState:      []byte("orphaned-without-store"),
			},
			acquired: true,
			want: TransferProgress{
				WriterGeneration:     8,
				PrevWriterGeneration: 8,
				Resumed:              true,
			},
		},
		{
			name: "expired lease drops the saved upload state",
			input: TransferProgressLeaseInput{
				WriterGeneration: 9,
				Offset:           100,
				HashState:        []byte("old-hash"),
				UploadStore:      &uploadStore,
				UploadState:      []byte("old-upload"),
			},
			acquired: true,
			want: TransferProgress{
				WriterGeneration:     10,
				PrevWriterGeneration: 9,
			},
		},
		{
			name: "expired lease during source verification restarts from the beginning",
			input: TransferProgressLeaseInput{
				WriterGeneration: 11,
				Offset:           200,
				HashState:        []byte("verify-hash"),
				VerifyingSource:  true,
			},
			acquired: true,
			want: TransferProgress{
				WriterGeneration:     12,
				PrevWriterGeneration: 11,
				VerifyingSource:      true,
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, acquired := PlanTransferProgressLease(tt.input, tt.leaseLive)
			if acquired != tt.acquired {
				t.Fatalf("acquired = %t, want %t", acquired, tt.acquired)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("progress = %+v, want %+v", got, tt.want)
			}
		})
	}
}
