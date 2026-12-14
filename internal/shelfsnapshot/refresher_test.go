package shelfsnapshot

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// fakeBuilder は合図をテストから送れる作り直し役。
type fakeBuilder struct {
	mu       sync.Mutex
	rebuilds int
	rebuilt  chan struct{}
	listens  chan chan<- struct{}
	listenFn func(ctx context.Context, ready func(), out chan<- struct{}) error
}

func newFakeBuilder() *fakeBuilder {
	return &fakeBuilder{rebuilt: make(chan struct{}, 100), listens: make(chan chan<- struct{}, 10)}
}

func (f *fakeBuilder) RebuildShelves(context.Context) error {
	f.mu.Lock()
	f.rebuilds++
	f.mu.Unlock()
	f.rebuilt <- struct{}{}
	return nil
}

func (f *fakeBuilder) ListenShelvesDirty(ctx context.Context, ready func(), out chan<- struct{}) error {
	if f.listenFn != nil {
		return f.listenFn(ctx, ready, out)
	}
	ready()
	f.listens <- out
	<-ctx.Done()
	return ctx.Err()
}

func (f *fakeBuilder) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.rebuilds
}

func waitRebuild(t *testing.T, f *fakeBuilder, within time.Duration) {
	t.Helper()
	select {
	case <-f.rebuilt:
	case <-time.After(within):
		t.Fatalf("no rebuild within %s (rebuilds=%d)", within, f.count())
	}
}

func noRebuild(t *testing.T, f *fakeBuilder, during time.Duration) {
	t.Helper()
	select {
	case <-f.rebuilt:
		t.Fatalf("unexpected rebuild (rebuilds=%d)", f.count())
	case <-time.After(during):
	}
}

func start(t *testing.T, f *fakeBuilder, cfg Config) context.CancelFunc {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- New(f, cfg).Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Errorf("Run returned %v, want context.Canceled", err)
		}
	})
	return cancel
}

func TestRefresher_RebuildsWhenListeningStarts(t *testing.T) {
	f := newFakeBuilder()
	start(t, f, Config{Debounce: time.Hour, MaxDelay: time.Hour, Interval: time.Hour, RetryBackoff: time.Hour})
	waitRebuild(t, f, time.Second)
}

func TestRefresher_DebouncesDirtySignals(t *testing.T) {
	f := newFakeBuilder()
	start(t, f, Config{Debounce: 100 * time.Millisecond, MaxDelay: time.Hour, Interval: time.Hour, RetryBackoff: time.Hour})
	waitRebuild(t, f, time.Second)
	out := <-f.listens

	// 合図が間隔 Debounce 未満で続く間は作り直さず、止んだら 1 回だけ作り直す。
	for range 5 {
		out <- struct{}{}
		time.Sleep(30 * time.Millisecond)
	}
	waitRebuild(t, f, time.Second)
	noRebuild(t, f, 300*time.Millisecond)
}

func TestRefresher_MaxDelayBoundsDebounce(t *testing.T) {
	f := newFakeBuilder()
	start(t, f, Config{Debounce: 200 * time.Millisecond, MaxDelay: 300 * time.Millisecond, Interval: time.Hour, RetryBackoff: time.Hour})
	waitRebuild(t, f, time.Second)
	out := <-f.listens

	// 合図が止まなくても、最初の合図から MaxDelay で作り直す。
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case out <- struct{}{}:
			}
			time.Sleep(50 * time.Millisecond)
		}
	}()
	defer close(stop)
	begin := time.Now()
	waitRebuild(t, f, 2*time.Second)
	if elapsed := time.Since(begin); elapsed > 900*time.Millisecond {
		t.Fatalf("rebuild after %s, want about MaxDelay", elapsed)
	}
}

func TestRefresher_RebuildsOnInterval(t *testing.T) {
	f := newFakeBuilder()
	start(t, f, Config{Debounce: time.Hour, MaxDelay: time.Hour, Interval: 100 * time.Millisecond, RetryBackoff: time.Hour})
	waitRebuild(t, f, time.Second)
	waitRebuild(t, f, time.Second)
	waitRebuild(t, f, time.Second)
}

func TestRefresher_RelistensAndRebuildsAfterListenFailure(t *testing.T) {
	f := newFakeBuilder()
	var mu sync.Mutex
	attempts := 0
	f.listenFn = func(ctx context.Context, ready func(), out chan<- struct{}) error {
		mu.Lock()
		attempts++
		n := attempts
		mu.Unlock()
		ready()
		if n == 1 {
			// 購読が切れた。その間の変更は合図が届かないので、購読し直したら作り直す。
			// 確立の直後の作り直しを先に通してから切る。
			time.Sleep(50 * time.Millisecond)
			return errors.New("connection lost")
		}
		<-ctx.Done()
		return ctx.Err()
	}
	start(t, f, Config{Debounce: time.Hour, MaxDelay: time.Hour, Interval: time.Hour, RetryBackoff: 10 * time.Millisecond})
	waitRebuild(t, f, time.Second)
	waitRebuild(t, f, time.Second)
}
