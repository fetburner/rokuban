package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

const encodeProfileValidationYAML = `
recording_hls:
  enabled: false
encode:
  profiles:
    - name: h264
      container: mp4
      video_codec: libx264
      audio_codec: aac
    - name: cutp
      cut: true
      container: mp4
      video_codec: libx264
      audio_codec: aac
    - name: hevc
      container: mp4
      video_codec: libx265
      audio_codec: aac
`

// TestServerEncodeProfiles_RoleIndependent は各ロールの HTTP ルートで encode
// プロファイル名を config どおりに検証し、一覧を定義順で返すことを確認する。
// config 順はアルファベット順と異なる。cut だけの選択は recording_hls が無効なら
// 拒み、cut と通常プロファイルの組み合わせは受け付ける。
//
// 壊し方: buildHTTPServer で EncodeProfileNames または CutProfileNames の代入を
// `if slices.Contains(roles, "api") {` に移す。それぞれ未知名または cut だけの
// 選択の 400、または非 api の一覧順アサーションが失敗する。
func TestServerEncodeProfiles_RoleIndependent(t *testing.T) {
	wantNames := []string{"h264", "cutp", "hevc"}
	for _, roles := range []string{"api", "notifier"} {
		t.Run(roles, func(t *testing.T) {
			base := startTestServer(t, roles, encodeProfileValidationYAML)

			t.Run("list_in_config_order", func(t *testing.T) {
				resp, err := http.Get(base + "/api/encode-profiles")
				if err != nil {
					t.Fatalf("GET /api/encode-profiles: %v", err)
				}
				defer func() { _ = resp.Body.Close() }()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("GET /api/encode-profiles status = %d, want 200", resp.StatusCode)
				}
				var listed []struct {
					Name string `json:"name"`
				}
				if err := json.NewDecoder(resp.Body).Decode(&listed); err != nil {
					t.Fatalf("decoding /api/encode-profiles: %v", err)
				}
				if len(listed) != len(wantNames) {
					t.Fatalf("listed %d profiles, want %d in config order: %#v", len(listed), len(wantNames), listed)
				}
				for i, want := range wantNames {
					if listed[i].Name != want {
						t.Errorf("profile[%d] = %q, want %q (config definition order)", i, listed[i].Name, want)
					}
				}
			})

			t.Run("unknown_encode_profile_is_rejected", func(t *testing.T) {
				unknown, err := postRuleWithEncodeProfiles(base, "unknown-profile", "missing")
				if err != nil {
					t.Fatalf("POST /api/rules with unknown encode profile: %v", err)
				}
				defer func() { _ = unknown.Body.Close() }()
				if unknown.StatusCode != http.StatusBadRequest {
					t.Fatalf("unknown encode profile status = %d, want 400", unknown.StatusCode)
				}
				var unknownErr struct {
					Error string `json:"error"`
				}
				if err := json.NewDecoder(unknown.Body).Decode(&unknownErr); err != nil {
					t.Fatalf("decoding unknown profile error: %v", err)
				}
				if !strings.Contains(unknownErr.Error, "unknown encode profile") {
					t.Errorf("unknown profile error = %q, want unknown encode profile", unknownErr.Error)
				}
			})

			t.Run("cut_only_selection_is_rejected", func(t *testing.T) {
				cutOnly, err := postRuleWithEncodeProfiles(base, "cut-only-profile", "cutp")
				if err != nil {
					t.Fatalf("POST /api/rules with cut-only profile: %v", err)
				}
				defer func() { _ = cutOnly.Body.Close() }()
				if cutOnly.StatusCode != http.StatusBadRequest {
					t.Fatalf("cut-only profile status = %d, want 400", cutOnly.StatusCode)
				}
				var cutErr struct {
					Error string `json:"error"`
				}
				if err := json.NewDecoder(cutOnly.Body).Decode(&cutErr); err != nil {
					t.Fatalf("decoding cut-only error: %v", err)
				}
				if !strings.Contains(cutErr.Error, "only cut profiles") {
					t.Errorf("cut-only error = %q, want only cut profiles", cutErr.Error)
				}
			})

			t.Run("known_cut_and_normal_profiles_are_accepted", func(t *testing.T) {
				valid, err := postRuleWithEncodeProfiles(base, "cut-and-normal-profiles", "cutp", "hevc")
				if err != nil {
					t.Fatalf("POST /api/rules with known cut and normal profiles: %v", err)
				}
				defer func() { _ = valid.Body.Close() }()
				if valid.StatusCode != http.StatusCreated {
					t.Fatalf("known cut and normal profiles status = %d, want 201", valid.StatusCode)
				}
			})
		})
	}
}

func postRuleWithEncodeProfiles(base, name string, profiles ...string) (*http.Response, error) {
	body, err := json.Marshal(map[string]any{
		"name":           name,
		"encodeProfiles": profiles,
	})
	if err != nil {
		return nil, fmt.Errorf("marshaling rule body: %w", err)
	}
	return http.Post(base+"/api/rules", "application/json", bytes.NewReader(body))
}
