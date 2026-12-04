package worker

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/encode"
)

var playbackTimelineMarkerFrames = []int{45, 106, 181, 240, 330, 401, 492, 540, 624}

type playbackTimelineFixtureManifest struct {
	Source       string `json:"source"`
	Encoded      string `json:"encoded"`
	MarkerFrames []int  `json:"markerFrames"`
}

// TestWritePlaybackTimelineFixture は、環境変数 ROKUBAN_PLAYBACK_TIMELINE_FIXTURE_DIR が
// 設定されているとき、web/e2e/recording-playback-timeline.mjs と home-resume-frame.mjs 用の
// 原本 TS と、製品の引数ビルダーで作った非カット MP4 をそのディレクトリへ書き出す。MP4 を Go 側で
// 作るのは、encode と同じ引数ビルダーを通すためである。JavaScript 側で
// ffmpeg の引数を組むと、製品の挙動からずれたまま判定だけ通りうる。
//
// 原本 TS の音声は AAC（放送の TS と同じ ADTS）にする。ブラウザの player が読むのは
// 放送の音声だけで、ほかの音声は再生に使えるとは限らない。
func TestWritePlaybackTimelineFixture(t *testing.T) {
	t.Parallel()
	fixtureDir := os.Getenv("ROKUBAN_PLAYBACK_TIMELINE_FIXTURE_DIR")
	if fixtureDir == "" {
		t.Skip("set ROKUBAN_PLAYBACK_TIMELINE_FIXTURE_DIR to export browser timeline fixtures")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("ffmpeg is required to export playback timeline fixtures: %v", err)
	}
	if err := os.MkdirAll(fixtureDir, 0o755); err != nil {
		t.Fatalf("create fixture directory: %v", err)
	}

	sourcePath := filepath.Join(fixtureDir, "original.ts")
	filterParts := make([]string, 0, len(playbackTimelineMarkerFrames))
	markerPositions := [][2]string{
		{"iw/4-24", "ih/4-24"}, {"iw/2-24", "ih/4-24"}, {"iw*3/4-24", "ih/4-24"},
		{"iw/4-24", "ih/2-24"}, {"iw/2-24", "ih/2-24"}, {"iw*3/4-24", "ih/2-24"},
		{"iw/4-24", "ih*3/4-24"}, {"iw/2-24", "ih*3/4-24"}, {"iw*3/4-24", "ih*3/4-24"},
	}
	for slot, frame := range playbackTimelineMarkerFrames {
		position := markerPositions[slot]
		filterParts = append(filterParts, fmt.Sprintf(
			"drawbox=x=%s:y=%s:w=48:h=48:color=white:t=fill:enable='eq(n\\,%d)'",
			position[0], position[1], frame,
		))
	}
	// The marker slot is encoded by its position in a 3x3 grid. The browser can
	// decode the actual displayed frame number instead of trusting the requested one.
	videoFilter := strings.Join(filterParts, ",")
	videoInput := "color=c=black:s=320x180:r=30000/1001:d=22"
	audioInput := "sine=frequency=440:sample_rate=48000:duration=22.7"
	// The GOP is 15 frames as in a broadcast. With 60 frames and interlaced coding, a player that
	// follows the growing file stopped converting after about 5 s (measured in Chrome; the cause
	// inside the player is not investigated).
	// The picture starts 0.7 s after the sound, as in a broadcast whose sound leads its first
	// picture. A player that puts time zero on the earliest stream instead of the first picture
	// shows every marker 0.7 s late, which a fixture whose streams start together would not show.
	inputArgs := []string{
		"-hide_banner", "-nostats", "-loglevel", "error", "-y",
		"-itsoffset", "0.7", "-f", "lavfi", "-i", videoInput,
		"-f", "lavfi", "-i", audioInput,
		"-map", "0:v:0", "-map", "1:a:0", "-vf", videoFilter,
		"-output_ts_offset", "9",
		"-c:v", "mpeg2video", "-b:v", "500k", "-g", "15", "-bf", "2",
		"-flags", "+ilme+ildct", "-pix_fmt", "yuv420p",
		"-c:a", "aac", "-b:a", "128k", "-f", "mpegts", sourcePath,
	}
	runPlaybackTimelineFFmpeg(t, ffmpeg, inputArgs, nil)

	// These are the h264 example settings in config.example.yml: progressive MP4,
	// H.264/AAC, 1080p, software deinterlace, CRF 23, medium preset.
	crf := 23
	profile := config.EncodeProfile{
		Name: "h264", Container: "mp4", VideoCodec: "libx264", AudioCodec: "aac",
		Height: 1080, Deinterlace: true, CRF: &crf, Preset: "medium",
	}
	encodedPath := filepath.Join(fixtureDir, "encoded.mp4")
	encodedArgs := encode.BuildFFmpegArgs(profile, sourcePath, encodedPath, false, nil)
	runPlaybackTimelineFFmpeg(t, ffmpeg, encodedArgs, nil)

	manifest := playbackTimelineFixtureManifest{
		Source: "original.ts", Encoded: "encoded.mp4",
		MarkerFrames: append([]int(nil), playbackTimelineMarkerFrames...),
	}
	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatalf("marshal fixture manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fixtureDir, "manifest.json"), append(manifestBytes, '\n'), 0o644); err != nil {
		t.Fatalf("write fixture manifest: %v", err)
	}
}

func runPlaybackTimelineFFmpeg(t *testing.T, ffmpeg string, args []string, extraFiles []*os.File) {
	t.Helper()
	cmd := exec.Command(ffmpeg, args...)
	cmd.ExtraFiles = extraFiles
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("ffmpeg %v: %v\n%s", args, err, output)
	}
}
