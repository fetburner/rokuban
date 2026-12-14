// Package shelfsnapshot は、無条件の棚の集計を写しとして作り直し続けるループを持つ。
//
// 写しの中身と公開の手順は store.RecordingShelfSnapshotBuilder の実装が持ち、このパッケージは
// いつ作り直すかだけを決める（docs/data/series.md「棚の写し」）。
package shelfsnapshot

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

// Config は作り直しの間合いを決める。
type Config struct {
	// Debounce は、合図が止んでから作り直すまで待つ時間。連続した書き込みを 1 回の作り直しにまとめる。
	Debounce time.Duration
	// MaxDelay は、合図が続いても最初の合図からこれだけ経てば作り直す上限。
	MaxDelay time.Duration
	// Interval は、合図が無くても作り直す間隔。合図の取りこぼしと、合図を出さない変更
	// （migration による関数の定義の変更など）を拾う。
	Interval time.Duration
	// RetryBackoff は、購読が切れたあと購読し直すまでの待ち時間。
	RetryBackoff time.Duration
}

// DefaultConfig は既定の間合いを返す。
func DefaultConfig() Config {
	return Config{
		Debounce:     time.Second,
		MaxDelay:     5 * time.Second,
		Interval:     15 * time.Minute,
		RetryBackoff: 5 * time.Second,
	}
}

// Refresher は棚の写しを作り直し続ける。プロセス全体で 1 本だけ動かす（呼び出し元がリーダー選出で守る）。
type Refresher struct {
	builder store.RecordingShelfSnapshotBuilder
	cfg     Config
	now     func() time.Time
}

// New は Refresher を生成する。
func New(builder store.RecordingShelfSnapshotBuilder, cfg Config) *Refresher {
	return &Refresher{builder: builder, cfg: cfg, now: time.Now}
}

// Run は ctx が終わるまで作り直しを続ける。
//
// 購読を始めるたびに 1 回作り直す。購読していない間の変更は合図が届かないので、
// 購読の確立（ready）のあとで作り直せば、それまでの変更はすべて入る。
// 作り直しの失敗はログに残して続け、次の合図か間隔で再び試みる。
func (r *Refresher) Run(ctx context.Context) error {
	for {
		err := r.runListening(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		slog.Warn("shelf snapshot: listening stopped, will retry", "err", err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(r.cfg.RetryBackoff):
		}
	}
}

func (r *Refresher) runListening(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	dirty := make(chan struct{}, 1)
	readyCh := make(chan struct{})
	listenErr := make(chan error, 1)
	go func() {
		listenErr <- r.builder.ListenShelvesDirty(ctx, func() { close(readyCh) }, dirty)
	}()

	select {
	case <-readyCh:
	case err := <-listenErr:
		return err
	case <-ctx.Done():
		<-listenErr
		return ctx.Err()
	}

	r.rebuild(ctx, "listen")

	interval := time.NewTimer(r.cfg.Interval)
	defer interval.Stop()
	var (
		debounce   *time.Timer
		debounceCh <-chan time.Time
		firstDirty time.Time
	)
	stopDebounce := func() {
		if debounce != nil {
			debounce.Stop()
		}
		debounce, debounceCh, firstDirty = nil, nil, time.Time{}
	}
	defer stopDebounce()

	for {
		select {
		case <-ctx.Done():
			<-listenErr
			return ctx.Err()
		case err := <-listenErr:
			if err == nil {
				err = errors.New("listener returned without error")
			}
			return err
		case <-dirty:
			now := r.now()
			if firstDirty.IsZero() {
				firstDirty = now
			}
			wait := r.cfg.Debounce
			if remaining := firstDirty.Add(r.cfg.MaxDelay).Sub(now); remaining < wait {
				wait = max(remaining, 0)
			}
			if debounce != nil {
				debounce.Stop()
			}
			debounce = time.NewTimer(wait)
			debounceCh = debounce.C
		case <-debounceCh:
			stopDebounce()
			r.rebuild(ctx, "dirty")
			interval.Reset(r.cfg.Interval)
		case <-interval.C:
			stopDebounce()
			r.rebuild(ctx, "interval")
			interval.Reset(r.cfg.Interval)
		}
	}
}

func (r *Refresher) rebuild(ctx context.Context, reason string) {
	start := r.now()
	if err := r.builder.RebuildShelves(ctx); err != nil {
		if ctx.Err() == nil {
			slog.Error("shelf snapshot: rebuild failed", "reason", reason, "err", err)
		}
		return
	}
	slog.Debug("shelf snapshot: rebuilt", "reason", reason, "elapsed", r.now().Sub(start))
}
