package originalformat

import (
	"errors"
	"testing"
)

func TestFromContentType(t *testing.T) {
	tests := []struct {
		name        string
		contentType string
		want        Format
		wantErr     bool
	}{
		// 現行 mirakc は TS の record に video/MP2T を付ける。
		{name: "transport stream", contentType: "video/MP2T", want: TS},
		{name: "transport stream case and spaces", contentType: " VIDEO/mp2t ", want: TS},
		// 空文字は形式の推測ではなく、現行 mirakc の録画契約（TS だけを書く）に基づく。
		{name: "unspecified follows the mirakc contract", contentType: "", want: TS},
		{name: "parameters are ignored", contentType: "video/MP2T; foo=bar", want: TS},
		{name: "case and spaces are ignored", contentType: " Video/mp2t ;foo=bar", want: TS},
		{name: "malformed value is unsupported", contentType: "video/MP2T; ;;=", wantErr: true},
		{name: "bare token without subtype is unsupported", contentType: "ts", wantErr: true},
		{name: "unparsable media type is unsupported", contentType: "/MP2T", wantErr: true},
		// MMT/TLV は未対応。TS として成功させない。
		{name: "second format is not transport stream", contentType: "video/MMTP", wantErr: true},
		{name: "unknown type is not transport stream", contentType: "application/x-rokuban-test-unknown", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := FromContentType(tt.contentType)
			if tt.wantErr {
				if !errors.Is(err, ErrUnsupported) {
					t.Fatalf("FromContentType(%q) error = %v, want ErrUnsupported", tt.contentType, err)
				}
				if got.Valid() {
					t.Fatalf("FromContentType(%q) = %q, want no valid format", tt.contentType, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("FromContentType(%q) error = %v", tt.contentType, err)
			}
			if got != tt.want {
				t.Errorf("FromContentType(%q) = %q, want %q", tt.contentType, got, tt.want)
			}
		})
	}
}

func TestFormatProperties(t *testing.T) {
	if !TS.Valid() {
		t.Error("TS.Valid() = false, want true")
	}
	if got := TS.Extension(); got != ".m2ts" {
		t.Errorf("TS.Extension() = %q, want .m2ts", got)
	}
	if got := TS.ContentType(); got != "video/MP2T" {
		t.Errorf("TS.ContentType() = %q, want video/MP2T", got)
	}
	if got := TS.Playback(); got != PlaybackBroadcastTS {
		t.Errorf("TS.Playback() = %q, want %q", got, PlaybackBroadcastTS)
	}
	if got := TS.CMDetectInput(); got != CMDetectInputBroadcastTS {
		t.Errorf("TS.CMDetectInput() = %q, want %q", got, CMDetectInputBroadcastTS)
	}
	// ingest が受け入れる形式（FromContentType が解決する形式）だけがコミットされる。
	if got, err := FromContentType(""); err != nil || got != Committed {
		t.Errorf("FromContentType(\"\") = %q, %v; want Committed (%q)", got, err, Committed)
	}
	if !Committed.Valid() {
		t.Errorf("Committed (%q) is not valid", Committed)
	}

	var unknown Format
	if unknown.Valid() {
		t.Error("zero Format is valid, want invalid")
	}
	if got := unknown.Extension(); got != "" {
		t.Errorf("unknown Extension() = %q, want empty", got)
	}
	// 未知の形式を TS の MIME で配らない。
	if got := unknown.ContentType(); got != "application/octet-stream" {
		t.Errorf("unknown ContentType() = %q, want application/octet-stream", got)
	}
	// 未知の形式を TS のプレイヤーへ渡さない。
	if got := unknown.Playback(); got != PlaybackNone {
		t.Errorf("unknown Playback() = %q, want PlaybackNone", got)
	}
	if got := Format("x-rokuban-test-second").Playback(); got != PlaybackNone {
		t.Errorf("second format Playback() = %q, want PlaybackNone", got)
	}
	// 未知の形式を放送 TS として CM 検出のツールへ渡さない。
	if got := unknown.CMDetectInput(); got != CMDetectInputNone {
		t.Errorf("unknown CMDetectInput() = %q, want CMDetectInputNone", got)
	}
	if got := Format("x-rokuban-test-second").CMDetectInput(); got != CMDetectInputNone {
		t.Errorf("second format CMDetectInput() = %q, want CMDetectInputNone", got)
	}
}
