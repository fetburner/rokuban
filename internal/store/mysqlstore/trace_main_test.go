package mysqlstore

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mysqltest"
)

// TestMain は計測専用（#2412）。マージしない。
// 自分自身を子プロセスとして 2 回起動し、旧方式（migrate）と新方式（snapshot）で全テストを 1 回ずつ回す。
// 同じランナーで両方式を測るためである。順は GITHUB_RUN_ATTEMPT の偶奇で入れ替える。
// go test が出力を表示するよう、子が通っても失敗で終える。
func TestMain(m *testing.M) {
	if os.Getenv("ROKUBAN_2412_CHILD") != "" {
		code := m.Run()
		mysqltest.DumpCITrace(os.Stdout)
		os.Exit(code)
	}
	order := []string{"migrate", "snapshot"}
	if attempt, _ := strconv.Atoi(os.Getenv("GITHUB_RUN_ATTEMPT")); attempt%2 == 0 {
		slices.Reverse(order)
	}
	for _, mode := range order {
		var out bytes.Buffer
		cmd := exec.Command(os.Args[0], os.Args[1:]...)
		cmd.Env = append(os.Environ(), "ROKUBAN_2412_CHILD=1", "ROKUBAN_MYSQL_SETUP_MODE="+mode)
		cmd.Stdout = &out
		cmd.Stderr = &out
		start := time.Now()
		err := cmd.Run()
		elapsed := time.Since(start)
		fmt.Printf("PAIRED mode=%s elapsed=%.3fs err=%v\n", mode, elapsed.Seconds(), err)
		for _, line := range strings.Split(out.String(), "\n") {
			if strings.HasPrefix(line, "TRACE ") {
				fmt.Println("TRACE-" + mode + " " + strings.TrimPrefix(line, "TRACE "))
			}
		}
		if err != nil {
			tail := out.String()
			if len(tail) > 4000 {
				tail = tail[len(tail)-4000:]
			}
			fmt.Println(tail)
		}
	}
	os.Exit(1)
}
