package store

import (
	"reflect"
	"testing"
)

func TestNormalizeRuleInput(t *testing.T) {
	var nilMap map[string]any
	emptyMap := map[string]any{}
	filled := map[string]any{"key": "value"}
	description, enabled, priority := "desc", false, int32(3)
	dedupe, keep, template := true, "until_encoded", "{{.Title}}"
	profiles := []string{"b", "", "a", "b"}

	tests := []struct {
		name string
		in   RuleInput
		want RuleInputValues
	}{
		{
			name: "defaults",
			in:   RuleInput{},
			want: RuleInputValues{
				Enabled: true, Priority: 10, KeepOriginal: "always",
				EncodeProfiles: []string{}, Metadata: map[string]any{},
			},
		},
		{
			name: "explicit values",
			in: RuleInput{
				Description: &description, Enabled: &enabled, Priority: &priority,
				DedupeEnabled: &dedupe, KeepOriginal: &keep, FilenameTemplate: &template,
			},
			want: RuleInputValues{
				Description: "desc", Priority: 3, DedupeEnabled: true, KeepOriginal: "until_encoded",
				EncodeProfiles: []string{}, FilenameTemplate: "{{.Title}}", Metadata: map[string]any{},
			},
		},
		{
			name: "encode profiles are canonicalized",
			in:   RuleInput{EncodeProfiles: &profiles},
			want: RuleInputValues{
				Enabled: true, Priority: 10, KeepOriginal: "always",
				EncodeProfiles: []string{"a", "b"}, Metadata: map[string]any{},
			},
		},
		{
			name: "metadata pointing to nil map",
			in:   RuleInput{Metadata: &nilMap},
			want: RuleInputValues{
				Enabled: true, Priority: 10, KeepOriginal: "always",
				EncodeProfiles: []string{}, Metadata: map[string]any{},
			},
		},
		{
			name: "metadata empty map",
			in:   RuleInput{Metadata: &emptyMap},
			want: RuleInputValues{
				Enabled: true, Priority: 10, KeepOriginal: "always",
				EncodeProfiles: []string{}, Metadata: map[string]any{},
			},
		},
		{
			name: "metadata with values",
			in:   RuleInput{Metadata: &filled},
			want: RuleInputValues{
				Enabled: true, Priority: 10, KeepOriginal: "always",
				EncodeProfiles: []string{}, Metadata: map[string]any{"key": "value"},
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := NormalizeRuleInput(tt.in)
			if got.Metadata == nil {
				t.Fatal("NormalizeRuleInput().Metadata = nil, want non-nil")
			}
			if got.EncodeProfiles == nil {
				t.Fatal("NormalizeRuleInput().EncodeProfiles = nil, want non-nil")
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("NormalizeRuleInput() = %+v, want %+v", got, tt.want)
			}
		})
	}
}
