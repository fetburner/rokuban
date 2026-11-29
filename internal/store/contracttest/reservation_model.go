package contracttest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/reservation"
	"github.com/fetburner/rokuban/internal/store"
)

// ReservationModelKind は操作列の 1 手が呼ぶ書き込みの種類である。
type ReservationModelKind string

// 操作の種類。文字列の値は失敗時の出力と回帰テストの貼り付けに使う。
const (
	// ReservationModelPutIntent は Reservations.PutIntent を呼ぶ。
	ReservationModelPutIntent ReservationModelKind = "PutIntent"
	// ReservationModelDeleteIntent は Reservations.DeleteIntent を呼ぶ。
	ReservationModelDeleteIntent ReservationModelKind = "DeleteIntent"
	// ReservationModelPatchOverrides は Reservations.PatchOverrides を呼ぶ。
	ReservationModelPatchOverrides ReservationModelKind = "PatchOverrides"
	// ReservationModelDeleteOverrides は Reservations.DeleteOverrides を呼ぶ。
	ReservationModelDeleteOverrides ReservationModelKind = "DeleteOverrides"
)

// ReservationModelProgram は操作列が指す番組である。A・B・C・D は仕込んだ番組、M は仕込まない番組を表す。
type ReservationModelProgram string

// 操作列が指す番組の名前。仕込みの内容は reservationModelSpecs が持つ。
const (
	// ReservationModelProgramA は射影・スナップショット・予約行を持つ番組（base なし、既定 site）。
	ReservationModelProgramA ReservationModelProgram = "A"
	// ReservationModelProgramB は A と同じ仕込みで、base に encodeProfiles「h264」を持つ番組。
	ReservationModelProgramB ReservationModelProgram = "B"
	// ReservationModelProgramC は射影から外れた凍結スナップショットと予約行だけを持つ番組（既定 site）。
	ReservationModelProgramC ReservationModelProgram = "C"
	// ReservationModelProgramD は別 site に A と同じ仕込みをした番組。site をまたぐ漏れを見る。
	ReservationModelProgramD ReservationModelProgram = "D"
	// ReservationModelProgramM は何も仕込まない番組。どの書き込みも仕込みに触れない ID を指す。
	ReservationModelProgramM ReservationModelProgram = "M"
)

// ReservationModelField は上書きのフィールド名である。値は reservation.Options の JSON 名と同じ。
type ReservationModelField string

// 上書きのフィールド。skip は上書きのキーではないので含めない（reservation.OverrideFields と同じ範囲）。
const (
	// ReservationModelPriority は priority（int）を指す。
	ReservationModelPriority ReservationModelField = "priority"
	// ReservationModelFilenameTemplate は filenameTemplate（string）を指す。
	ReservationModelFilenameTemplate ReservationModelField = "filenameTemplate"
	// ReservationModelKeepOriginal は keepOriginal（string）を指す。
	ReservationModelKeepOriginal ReservationModelField = "keepOriginal"
	// ReservationModelEncodeProfiles は encodeProfiles（[]string）を指す。空配列は「エンコードなし」の上書き。
	ReservationModelEncodeProfiles ReservationModelField = "encodeProfiles"
)

// ReservationModelSet は PATCH で 1 フィールドに設定する値である。
// Value の型はフィールドに従う。priority は int、filenameTemplate と keepOriginal は string、
// encodeProfiles は []string（空の非 nil 値を含む）。
type ReservationModelSet struct {
	Field ReservationModelField
	Value any
}

// ReservationModelOp は操作列の 1 手である。Action は PutIntent だけが使い、
// Set と Reset は PatchOverrides だけが使う。同じフィールドを Set と Reset の両方に挙げた手は不正として扱う。
type ReservationModelOp struct {
	Kind    ReservationModelKind
	Program ReservationModelProgram
	// Action は PutIntent の録画意図（reservation.IntentRecord か reservation.IntentSkip）。
	Action string
	Set    []ReservationModelSet
	Reset  []ReservationModelField
}

// reservationModelOpsPerSeed は、固定 seed 1 つから生成する操作列の手数である。
const reservationModelOpsPerSeed = 40

const (
	reservationModelOtherSite = "contract-other"
	// reservationModelMissingID は仕込みの番組 ID（7e14 台）と衝突しない固定値で、M が指す。
	reservationModelMissingID int64 = 1000000000
	// reservationModelStream は PCG の 2 つ目の seed で、生成系列を seed ごとに固定する。
	reservationModelStream uint64 = 0x5245534d4f44454c
)

// reservationModelRegressions は、失敗から切り出して固定する名前つきの操作列である。
// RunReservationModel が各列を regression=<名前> のサブテストとして流す。
var reservationModelRegressions = []struct {
	Name string
	Ops  []ReservationModelOp
}{
	{"delete intent keeps overrides", []ReservationModelOp{
		{Kind: ReservationModelPatchOverrides, Program: ReservationModelProgramA,
			Set: []ReservationModelSet{{Field: ReservationModelPriority, Value: 3}}},
		{Kind: ReservationModelPutIntent, Program: ReservationModelProgramA, Action: reservation.IntentRecord},
		{Kind: ReservationModelDeleteIntent, Program: ReservationModelProgramA},
	}},
	{"delete intent without an intent advances the revision", []ReservationModelOp{
		{Kind: ReservationModelDeleteIntent, Program: ReservationModelProgramA},
	}},
}

// reservationModelSeeds は RunReservationModel が流す固定 seed である。
// 数は TestReservationModelCoverage が全 seed の操作列で各種の出来事が起きることを確かめる範囲に決める。
var reservationModelSeeds = []uint64{1, 2, 3, 4, 5, 6, 7, 8}

var reservationModelEpoch = time.Date(2027, time.January, 10, 3, 0, 0, 0, time.UTC)

// reservationModelProgramSpec は 1 つの番組の仕込みと、モデルが持つ固定の事実（site・base・開始時刻）である。
type reservationModelProgramSpec struct {
	Name ReservationModelProgram
	Site string
	// Missing は、仕込まない番組かどうか。
	Missing bool
	// Base は予約行の base（ruler の導出結果の代わりに仕込む固定値）。nil なら NULL。
	Base    map[ReservationModelField]any
	Options ReservationProgramOptions
}

var reservationModelSpecs = []reservationModelProgramSpec{
	{Name: ReservationModelProgramA, Site: store.DefaultSite, Options: ReservationProgramOptions{
		Projection: true, Snapshot: true, Reservation: true, StartAt: reservationModelEpoch,
	}},
	{Name: ReservationModelProgramB, Site: store.DefaultSite,
		Base: map[ReservationModelField]any{ReservationModelEncodeProfiles: []string{"h264"}},
		Options: ReservationProgramOptions{
			Projection: true, Snapshot: true, Reservation: true, StartAt: reservationModelEpoch.Add(time.Hour),
		}},
	{Name: ReservationModelProgramC, Site: store.DefaultSite, Options: ReservationProgramOptions{
		Snapshot: true, Reservation: true, StartAt: reservationModelEpoch.Add(2 * time.Hour),
	}},
	{Name: ReservationModelProgramD, Site: reservationModelOtherSite, Options: ReservationProgramOptions{
		Projection: true, Snapshot: true, Reservation: true, StartAt: reservationModelEpoch.Add(3 * time.Hour),
	}},
	{Name: ReservationModelProgramM, Site: store.DefaultSite, Missing: true},
}

var reservationModelSites = []string{store.DefaultSite, reservationModelOtherSite}

func reservationModelSpec(name ReservationModelProgram) *reservationModelProgramSpec {
	for i := range reservationModelSpecs {
		if reservationModelSpecs[i].Name == name {
			return &reservationModelSpecs[i]
		}
	}
	return nil
}

// reservationModelObservation は 1 番組について公開契約で観測できる値である。
// Overrides と Base は JSON を decode した値で比べる（整形と並びに依らない）。空の上書きは nil。
type reservationModelObservation struct {
	Found      bool
	Intent     string
	Overrides  any
	Base       any
	Title      string
	StartAt    int64
	DurationMs int64
}

// reservationModelSnapshot は全番組と site ごとの版の観測である。
type reservationModelSnapshot struct {
	Programs  map[ReservationModelProgram]reservationModelObservation
	Revisions map[string]int64
}

// reservationModelSUT は操作列を流す相手である。モデルも、実際の DB 実装も、この形で流す。
type reservationModelSUT interface {
	write(ctx context.Context, op ReservationModelOp) error
	observe(ctx context.Context) (reservationModelSnapshot, error)
}

// reservationModel は予約の意図・上書き・版の状態機械である。製品の判断（reservation.MergeOverrides・
// reservation.EffectiveOptions・store.PlanOverridesPatch など）は呼ばず、規則を map と slice で書く。
// 規則の出典は各 Reservations メソッドの doc コメントと、上書きは「空 = 行が無い」（不変条件 10）。
type reservationModel struct {
	intents   map[ReservationModelProgram]string
	overrides map[ReservationModelProgram]map[ReservationModelField]any
	revisions map[string]int64
	// facts は仕込みが決めるスナップショットの値で、adoptSnapshots が仕込み後の最初の観測から取り込む。
	facts map[ReservationModelProgram]reservationModelFacts
	// coverage は、この状態機械が各種の出来事を起こした回数である。操作列が空虚でないかを確かめる。
	coverage map[string]int
}

// reservationModelFacts は仕込んだ番組のスナップショットの値である。書き込みでは変わらない。
type reservationModelFacts struct {
	Title      string
	StartAt    int64
	DurationMs int64
}

func newReservationModel() *reservationModel {
	return &reservationModel{
		intents:   map[ReservationModelProgram]string{},
		overrides: map[ReservationModelProgram]map[ReservationModelField]any{},
		revisions: map[string]int64{},
		facts:     map[ReservationModelProgram]reservationModelFacts{},
		coverage:  map[string]int{},
	}
}

// adoptSnapshots は、仕込み後の最初の観測からスナップショットの値（Title・StartAt・DurationMs）を取り込む。
// 値は fixture が決めるので、モデルは持たない。以後は、取り込んだ値から観測が変わらないことを比べる。
func (m *reservationModel) adoptSnapshots(initial reservationModelSnapshot) {
	for _, spec := range reservationModelSpecs {
		if spec.Missing {
			continue
		}
		obs, ok := initial.Programs[spec.Name]
		if !ok || !obs.Found {
			continue
		}
		m.facts[spec.Name] = reservationModelFacts{Title: obs.Title, StartAt: obs.StartAt, DurationMs: obs.DurationMs}
	}
}

// write はモデルに 1 手を適用し、実装の書き込みが返すべきエラーを返す（成功は nil）。
// 戻り値の型は実装と同じ（store.ErrNotFound と *reservation.InvalidEffectiveOptionsError）。
func (m *reservationModel) write(_ context.Context, op ReservationModelOp) error {
	spec := reservationModelSpec(op.Program)
	if spec.Missing {
		// 仕込まない番組への PutIntent と PatchOverrides は ErrNotFound（状態も版も変えない）。
		// Delete は「行が無くても成功する」「同じ tx で版を 1 進める」と doc にあるので成功させる。
		if op.Kind == ReservationModelPutIntent || op.Kind == ReservationModelPatchOverrides {
			m.coverage["missing write rejected"]++
			return store.ErrNotFound
		}
		m.revisions[spec.Site]++
		m.coverage["missing delete"]++
		return nil
	}

	p := spec.Name
	switch op.Kind {
	case ReservationModelPutIntent:
		if m.intents[p] == op.Action {
			m.coverage["duplicate PutIntent"]++
		}
		m.intents[p] = op.Action
	case ReservationModelDeleteIntent:
		if _, ok := m.intents[p]; !ok {
			m.coverage["noop DeleteIntent"]++
		}
		delete(m.intents, p)
	case ReservationModelDeleteOverrides:
		if len(m.overrides[p]) == 0 {
			m.coverage["noop DeleteOverrides"]++
		}
		delete(m.overrides, p)
	case ReservationModelPatchOverrides:
		return m.patch(spec, op)
	default:
		return fmt.Errorf("unknown operation kind %q", op.Kind)
	}
	m.revisions[spec.Site]++
	m.coverage["ok "+string(op.Kind)]++
	if spec.Site != store.DefaultSite {
		m.coverage["other site write"]++
	}
	return nil
}

// patch は PatchOverrides の規則を適用する。Set を設定し、Reset を取り除き、触れていないフィールドは残す。
// 実効値（上書き優先、無ければ base）の keepOriginal が until_encoded なのに encodeProfiles が空なら拒否し、
// 状態も版も変えない。マージ結果が空なら上書きの行を消す。
func (m *reservationModel) patch(spec *reservationModelProgramSpec, op ReservationModelOp) error {
	p := spec.Name
	next := map[ReservationModelField]any{}
	for field, value := range m.overrides[p] {
		next[field] = value
	}
	for _, s := range op.Set {
		next[s.Field] = s.Value
	}
	for _, field := range op.Reset {
		delete(next, field)
	}
	if len(op.Set) == 0 && len(op.Reset) == 0 {
		m.coverage["empty PatchOverrides"]++
	}
	if msg := modelEffectiveProblem(spec.Base, next); msg != "" {
		m.coverage["rejected PatchOverrides"]++
		return &reservation.InvalidEffectiveOptionsError{Message: msg}
	}
	if len(next) == 0 {
		if len(m.overrides[p]) > 0 {
			m.coverage["row removed by patch"]++
		}
		delete(m.overrides, p)
	} else {
		m.overrides[p] = next
	}
	m.revisions[spec.Site]++
	m.coverage["ok PatchOverrides"]++
	if spec.Site != store.DefaultSite {
		m.coverage["other site write"]++
	}
	return nil
}

// modelEffectiveProblem は、上書き（マージ後）と base から実効値を組み、不正なら理由を返す。不正でなければ空。
// 実効値は、上書きに値があればそれ、無ければ base の値である。
func modelEffectiveProblem(base, overrides map[ReservationModelField]any) string {
	keep, ok := modelEffective(base, overrides, ReservationModelKeepOriginal)
	if !ok || keep != "until_encoded" {
		return ""
	}
	profiles, _ := modelEffective(base, overrides, ReservationModelEncodeProfiles)
	if list, _ := profiles.([]string); len(list) > 0 {
		return ""
	}
	return `effective keepOriginal is "until_encoded" but effective encodeProfiles is empty`
}

func modelEffective(base, overrides map[ReservationModelField]any, field ReservationModelField) (any, bool) {
	if v, ok := overrides[field]; ok {
		return v, true
	}
	v, ok := base[field]
	return v, ok
}

// observe はモデルの観測を返す。各番組の値は、実装が返すはずの公開契約の形（decode 済みの JSON）に揃える。
func (m *reservationModel) observe(_ context.Context) (reservationModelSnapshot, error) {
	snap := reservationModelSnapshot{
		Programs:  map[ReservationModelProgram]reservationModelObservation{},
		Revisions: map[string]int64{},
	}
	for _, spec := range reservationModelSpecs {
		if spec.Missing {
			snap.Programs[spec.Name] = reservationModelObservation{}
			continue
		}
		f := m.facts[spec.Name]
		obs := reservationModelObservation{
			Found:      true,
			Title:      f.Title,
			StartAt:    f.StartAt,
			DurationMs: f.DurationMs,
		}
		if action, ok := m.intents[spec.Name]; ok {
			obs.Intent = action
		}
		if len(m.overrides[spec.Name]) > 0 {
			raw, err := json.Marshal(m.overrides[spec.Name])
			if err != nil {
				return reservationModelSnapshot{}, fmt.Errorf("encoding model overrides: %w", err)
			}
			obs.Overrides, err = decodeReservationJSON(raw)
			if err != nil {
				return reservationModelSnapshot{}, err
			}
		}
		if spec.Base != nil {
			raw, err := json.Marshal(spec.Base)
			if err != nil {
				return reservationModelSnapshot{}, fmt.Errorf("encoding model base: %w", err)
			}
			obs.Base, err = decodeReservationJSON(raw)
			if err != nil {
				return reservationModelSnapshot{}, err
			}
		}
		snap.Programs[spec.Name] = obs
	}
	for _, site := range reservationModelSites {
		snap.Revisions[site] = m.revisions[site]
	}
	return snap, nil
}

// decodeReservationJSON は JSON を比較用の値に decode する。空なら nil（行が無い、または NULL）。
func decodeReservationJSON(raw []byte) (any, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, fmt.Errorf("decoding %s: %w", raw, err)
	}
	return v, nil
}

// reservationModelDB は DB 実装を reservationModelSUT として流す。番組 ID は seed ごとに仕込んだ値を引く。
type reservationModelDB struct {
	f    ReservationsFixture
	refs map[ReservationModelProgram]reservationModelRef
}

type reservationModelRef struct {
	site      string
	programID int64
}

func (d *reservationModelDB) write(ctx context.Context, op ReservationModelOp) error {
	ref := d.refs[op.Program]
	switch op.Kind {
	case ReservationModelPutIntent:
		return d.f.Store.PutIntent(ctx, ref.site, ref.programID, op.Action)
	case ReservationModelDeleteIntent:
		return d.f.Store.DeleteIntent(ctx, ref.site, ref.programID)
	case ReservationModelDeleteOverrides:
		return d.f.Store.DeleteOverrides(ctx, ref.site, ref.programID)
	case ReservationModelPatchOverrides:
		patch, err := overridesPatchOf(op)
		if err != nil {
			return err
		}
		return d.f.Store.PatchOverrides(ctx, ref.site, ref.programID, patch)
	}
	return fmt.Errorf("unknown operation kind %q", op.Kind)
}

// overridesPatchOf は操作の PATCH を実装の入力へ写す。値の型は validateReservationModelOp が検査済みとする。
func overridesPatchOf(op ReservationModelOp) (reservation.OverridesPatch, error) {
	var patch reservation.OverridesPatch
	for _, s := range op.Set {
		switch s.Field {
		case ReservationModelPriority:
			v, ok := s.Value.(int)
			if !ok {
				return patch, fmt.Errorf("priority value %#v is not an int", s.Value)
			}
			patch.Priority = &v
		case ReservationModelFilenameTemplate:
			v, ok := s.Value.(string)
			if !ok {
				return patch, fmt.Errorf("filenameTemplate value %#v is not a string", s.Value)
			}
			patch.FilenameTemplate = &v
		case ReservationModelKeepOriginal:
			v, ok := s.Value.(string)
			if !ok {
				return patch, fmt.Errorf("keepOriginal value %#v is not a string", s.Value)
			}
			patch.KeepOriginal = &v
		case ReservationModelEncodeProfiles:
			v, ok := s.Value.([]string)
			if !ok {
				return patch, fmt.Errorf("encodeProfiles value %#v is not a []string", s.Value)
			}
			patch.EncodeProfiles = &v
		default:
			return patch, fmt.Errorf("unknown field %q", s.Field)
		}
	}
	for _, field := range op.Reset {
		switch field {
		case ReservationModelPriority:
			patch.Reset = append(patch.Reset, reservation.OverridePriority)
		case ReservationModelFilenameTemplate:
			patch.Reset = append(patch.Reset, reservation.OverrideFilenameTemplate)
		case ReservationModelKeepOriginal:
			patch.Reset = append(patch.Reset, reservation.OverrideKeepOriginal)
		case ReservationModelEncodeProfiles:
			patch.Reset = append(patch.Reset, reservation.OverrideEncodeProfiles)
		default:
			return patch, fmt.Errorf("unknown reset field %q", field)
		}
	}
	return patch, nil
}

func (d *reservationModelDB) observe(ctx context.Context) (reservationModelSnapshot, error) {
	snap := reservationModelSnapshot{
		Programs:  map[ReservationModelProgram]reservationModelObservation{},
		Revisions: map[string]int64{},
	}
	for _, spec := range reservationModelSpecs {
		ref := d.refs[spec.Name]
		details, err := d.f.Store.GetReservation(ctx, ref.site, ref.programID)
		if errors.Is(err, store.ErrNotFound) {
			snap.Programs[spec.Name] = reservationModelObservation{}
			continue
		}
		if err != nil {
			return reservationModelSnapshot{}, fmt.Errorf("GetReservation(program %s): %w", spec.Name, err)
		}
		obs := reservationModelObservation{
			Found:      true,
			Title:      details.Snapshot.Title,
			StartAt:    details.Snapshot.StartAt.Unix(),
			DurationMs: details.Snapshot.DurationMs,
		}
		if details.IntentAction != nil {
			obs.Intent = *details.IntentAction
		}
		if obs.Overrides, err = decodeReservationJSON(details.Overrides); err != nil {
			return reservationModelSnapshot{}, fmt.Errorf("program %s overrides: %w", spec.Name, err)
		}
		if obs.Base, err = decodeReservationJSON(details.Reservation.Base); err != nil {
			return reservationModelSnapshot{}, fmt.Errorf("program %s base: %w", spec.Name, err)
		}
		snap.Programs[spec.Name] = obs
	}
	for _, site := range reservationModelSites {
		rev, err := d.f.Pass.GetRulerInputRevision(ctx, site)
		if err != nil {
			return reservationModelSnapshot{}, fmt.Errorf("GetRulerInputRevision(%q): %w", site, err)
		}
		snap.Revisions[site] = rev
	}
	return snap, nil
}

// RunReservationModel は固定 seed の操作列と、名前つきの回帰の列を新しい DB から順に流し、
// 各手の後で実装をモデルと比べる。失敗したら、食い違いの手・期待と実際・それまでの操作列・再現コマンドを出す。
func RunReservationModel(t *testing.T, newStore NewReservationsStore) {
	t.Helper()
	pkg := reproPackage(2)
	for _, seed := range reservationModelSeeds {
		t.Run(fmt.Sprintf("seed=%d", seed), func(t *testing.T) {
			runReservationModelSubtest(t, pkg, newStore, fmt.Sprintf("seed=%d", seed), generateReservationModelOps(seed))
		})
	}
	for _, r := range reservationModelRegressions {
		t.Run("regression="+r.Name, func(t *testing.T) {
			runReservationModelSubtest(t, pkg, newStore, "regression="+r.Name, r.Ops)
		})
	}
}

// runReservationModelSubtest は 1 本の列を DB 実装に流す。食い違いがあれば、再現コマンドを添えて失敗させる。
func runReservationModelSubtest(t *testing.T, pkg string, newStore NewReservationsStore, label string, ops []ReservationModelOp) {
	t.Helper()
	if report := runReservationModelDB(t, newStore, label, ops); report != "" {
		t.Fatal(report + fmt.Sprintf("  reproduce: go test %s -run '%s$' -count=1\n", pkg, t.Name()))
	}
}

// runReservationModelDB は操作列を DB 実装に流し、食い違いの報告を返す（一致なら空）。
func runReservationModelDB(t *testing.T, newStore NewReservationsStore, label string, ops []ReservationModelOp) string {
	t.Helper()
	f := newStore(t)
	if f.Pass == nil {
		t.Fatal("reservations fixture needs Pass")
	}
	refs := map[ReservationModelProgram]reservationModelRef{}
	for _, spec := range reservationModelSpecs {
		if spec.Missing {
			refs[spec.Name] = reservationModelRef{site: store.DefaultSite, programID: reservationModelMissingID}
			continue
		}
		options := spec.Options
		options.Site = spec.Site
		if spec.Base != nil {
			raw, err := json.Marshal(spec.Base)
			if err != nil {
				t.Fatalf("encoding base of program %s: %v", spec.Name, err)
			}
			options.Base = raw
		}
		site, programID := f.NewProgram(t, options)
		if site != spec.Site {
			t.Fatalf("program %s seeded at site %q, want %q", spec.Name, site, spec.Site)
		}
		refs[spec.Name] = reservationModelRef{site: site, programID: programID}
	}
	return checkReservationModelOps(context.Background(), label, &reservationModelDB{f: f, refs: refs}, ops)
}

// checkReservationModelOps は操作列をモデルと actual に同時に流し、各手の後の書き込み結果と観測を比べる。
// 最初に食い違った手の報告を返す（一致なら空）。DB 実行もテストのスタブも、この関数を通す。
// スナップショットの値は、仕込み後の最初の観測から取り込む（モデルは持たない）。
func checkReservationModelOps(ctx context.Context, label string, actual reservationModelSUT, ops []ReservationModelOp) string {
	expected := newReservationModel()
	fail := func(step int, detail string) string {
		return reservationModelReport(label, ops, step, detail)
	}
	for i, op := range ops {
		if err := validateReservationModelOp(op); err != nil {
			return fail(i+1, fmt.Sprintf("invalid operation %s: %v", formatReservationModelOp(op), err))
		}
	}
	initial, err := actual.observe(ctx)
	if err != nil {
		return fail(0, "observing actual: "+err.Error())
	}
	expected.adoptSnapshots(initial)
	if detail := compareReservationSnapshots(ctx, expected, initial); detail != "" {
		return fail(0, "initial state: "+detail)
	}
	for i, op := range ops {
		step := i + 1
		want := classifyReservationWriteError(expected.write(ctx, op))
		got := classifyReservationWriteError(actual.write(ctx, op))
		if want != got {
			return fail(step, fmt.Sprintf("%s: write result want %s, got %s", formatReservationModelOp(op), want, got))
		}
		snap, err := actual.observe(ctx)
		if err != nil {
			return fail(step, "observing actual: "+err.Error())
		}
		if detail := compareReservationSnapshots(ctx, expected, snap); detail != "" {
			return fail(step, formatReservationModelOp(op)+": "+detail)
		}
	}
	return ""
}

// compareReservationSnapshots は、モデルの観測と got を比べ、食い違いを説明する文を返す（一致なら空）。
func compareReservationSnapshots(ctx context.Context, expected *reservationModel, got reservationModelSnapshot) string {
	want, err := expected.observe(ctx)
	if err != nil {
		return "observing model: " + err.Error()
	}
	var diffs []string
	for _, spec := range reservationModelSpecs {
		w, g := want.Programs[spec.Name], got.Programs[spec.Name]
		if !reflect.DeepEqual(w, g) {
			diffs = append(diffs, fmt.Sprintf("program %s: want %+v, got %+v", spec.Name, w, g))
		}
	}
	for _, site := range reservationModelSites {
		if w, g := want.Revisions[site], got.Revisions[site]; w != g {
			diffs = append(diffs, fmt.Sprintf("ruler input revision of site %q: want %d, got %d", site, w, g))
		}
	}
	return strings.Join(diffs, "; ")
}

// classifyReservationWriteError は書き込みの結果を比べられる分類にする。型の一致だけを見る。
func classifyReservationWriteError(err error) string {
	var invalid *reservation.InvalidEffectiveOptionsError
	switch {
	case err == nil:
		return "success"
	case errors.Is(err, store.ErrNotFound):
		return "ErrNotFound"
	case errors.As(err, &invalid):
		return "InvalidEffectiveOptionsError"
	default:
		return "unexpected error: " + err.Error()
	}
}

// reservationModelReport は食い違いの報告を組む。seed・手の番号・期待と実際・それまでの操作列を含む。
func reservationModelReport(label string, ops []ReservationModelOp, step int, detail string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "reservation model diverged (%s) at step %d of %d\n", label, step, len(ops))
	fmt.Fprintf(&b, "  %s\n", detail)
	if step == 0 {
		b.WriteString("  operations: none (the initial state differs)\n")
	} else {
		fmt.Fprintf(&b, "  operations 1..%d (to pin this case, add them to reservationModelRegressions):\n%s", step, formatReservationModelOps(ops[:step]))
	}
	return b.String()
}

// formatReservationModelOps は操作列を []contracttest.ReservationModelOp の Go リテラルとして返す。
func formatReservationModelOps(ops []ReservationModelOp) string {
	var b strings.Builder
	b.WriteString("[]contracttest.ReservationModelOp{\n")
	for _, op := range ops {
		fmt.Fprintf(&b, "\t%s,\n", formatReservationModelOp(op))
	}
	b.WriteString("}\n")
	return b.String()
}

func formatReservationModelOp(op ReservationModelOp) string {
	parts := []string{fmt.Sprintf("Kind: %q", op.Kind), fmt.Sprintf("Program: %q", op.Program)}
	if op.Action != "" {
		parts = append(parts, fmt.Sprintf("Action: %q", op.Action))
	}
	if len(op.Set) > 0 {
		sets := make([]string, 0, len(op.Set))
		for _, s := range op.Set {
			sets = append(sets, fmt.Sprintf("{Field: %q, Value: %#v}", s.Field, s.Value))
		}
		parts = append(parts, "Set: []contracttest.ReservationModelSet{"+strings.Join(sets, ", ")+"}")
	}
	if len(op.Reset) > 0 {
		resets := make([]string, 0, len(op.Reset))
		for _, field := range op.Reset {
			resets = append(resets, fmt.Sprintf("%q", field))
		}
		parts = append(parts, "Reset: []contracttest.ReservationModelField{"+strings.Join(resets, ", ")+"}")
	}
	return "{" + strings.Join(parts, ", ") + "}"
}

// validateReservationModelOp は操作の形が仕様の範囲内かを検査する。範囲外は操作列を書いた側の誤りとして扱う。
func validateReservationModelOp(op ReservationModelOp) error {
	if reservationModelSpec(op.Program) == nil {
		return fmt.Errorf("unknown program %q", op.Program)
	}
	switch op.Kind {
	case ReservationModelPutIntent:
		if op.Action != reservation.IntentRecord && op.Action != reservation.IntentSkip {
			return fmt.Errorf("unknown intent action %q", op.Action)
		}
		if len(op.Set) > 0 || len(op.Reset) > 0 {
			return errors.New("PutIntent takes no overrides")
		}
		return nil
	case ReservationModelDeleteIntent, ReservationModelDeleteOverrides:
		if op.Action != "" || len(op.Set) > 0 || len(op.Reset) > 0 {
			return fmt.Errorf("%s takes no arguments", op.Kind)
		}
		return nil
	case ReservationModelPatchOverrides:
		if op.Action != "" {
			return errors.New("PatchOverrides takes no action")
		}
		return validateReservationModelPatch(op)
	}
	return fmt.Errorf("unknown operation kind %q", op.Kind)
}

func validateReservationModelPatch(op ReservationModelOp) error {
	seen := map[ReservationModelField]bool{}
	for _, s := range op.Set {
		if seen[s.Field] {
			return fmt.Errorf("field %q is set twice", s.Field)
		}
		seen[s.Field] = true
		ok := false
		switch s.Field {
		case ReservationModelPriority:
			_, ok = s.Value.(int)
		case ReservationModelFilenameTemplate, ReservationModelKeepOriginal:
			_, ok = s.Value.(string)
		case ReservationModelEncodeProfiles:
			_, ok = s.Value.([]string)
		default:
			return fmt.Errorf("unknown field %q", s.Field)
		}
		if !ok {
			return fmt.Errorf("field %q has value %#v of the wrong type", s.Field, s.Value)
		}
	}
	reset := map[ReservationModelField]bool{}
	for _, field := range op.Reset {
		if reset[field] {
			return fmt.Errorf("field %q is reset twice", field)
		}
		if seen[field] {
			return fmt.Errorf("field %q is both set and reset", field)
		}
		reset[field] = true
		switch field {
		case ReservationModelPriority, ReservationModelFilenameTemplate, ReservationModelKeepOriginal, ReservationModelEncodeProfiles:
		default:
			return fmt.Errorf("unknown reset field %q", field)
		}
	}
	return nil
}

// generateReservationModelOps は seed から固定の操作列を作る。意図の有無や上書きの状態を見ずに、重みつきで引く。
// 上書きが不正になる形・空になる形・何も変えない形は、重みで意図して混ぜる。
func generateReservationModelOps(seed uint64) []ReservationModelOp {
	rng := rand.New(rand.NewPCG(seed, reservationModelStream))
	ops := make([]ReservationModelOp, 0, reservationModelOpsPerSeed)
	for range reservationModelOpsPerSeed {
		ops = append(ops, generateReservationModelOp(rng))
	}
	return ops
}

var (
	reservationModelProgramOrder = []ReservationModelProgram{
		ReservationModelProgramA, ReservationModelProgramB, ReservationModelProgramC,
		ReservationModelProgramD, ReservationModelProgramM,
	}
	reservationModelKindOrder = []ReservationModelKind{
		ReservationModelPutIntent, ReservationModelDeleteIntent,
		ReservationModelPatchOverrides, ReservationModelDeleteOverrides,
	}
	reservationModelFieldOrder = []ReservationModelField{
		ReservationModelPriority, ReservationModelFilenameTemplate,
		ReservationModelKeepOriginal, ReservationModelEncodeProfiles,
	}
)

func generateReservationModelOp(rng *rand.Rand) ReservationModelOp {
	program := reservationModelProgramOrder[pickWeighted(rng, []int{25, 25, 15, 20, 15})]
	kind := reservationModelKindOrder[pickWeighted(rng, []int{25, 15, 45, 15})]
	op := ReservationModelOp{Kind: kind, Program: program}
	switch kind {
	case ReservationModelPutIntent:
		op.Action = []string{reservation.IntentRecord, reservation.IntentSkip}[rng.IntN(2)]
	case ReservationModelPatchOverrides:
		op.Set, op.Reset = generateReservationPatch(rng)
	}
	return op
}

// generateReservationPatch は PATCH の形を重みで選ぶ。Set と Reset は同じフィールドを挙げない。
func generateReservationPatch(rng *rand.Rand) ([]ReservationModelSet, []ReservationModelField) {
	fields := reservationModelFieldOrder
	switch pickWeighted(rng, []int{30, 15, 20, 20, 15}) {
	case 0: // 1〜3 フィールドを設定し、残りから 0〜1 フィールドを reset する。
		perm := rng.Perm(len(fields))
		nSet := 1 + rng.IntN(3)
		var set []ReservationModelSet
		for _, i := range perm[:nSet] {
			set = append(set, randomReservationSet(rng, fields[i]))
		}
		var reset []ReservationModelField
		if rng.IntN(2) == 0 {
			reset = []ReservationModelField{fields[perm[nSet]]}
		}
		return set, reset
	case 1: // 何も変えない patch。
		return nil, nil
	case 2: // keepOriginal を until_encoded にし、encodeProfiles の状態を変える（不正・有効の両方になる）。
		set := []ReservationModelSet{{Field: ReservationModelKeepOriginal, Value: "until_encoded"}}
		switch rng.IntN(3) {
		case 0:
			if rng.IntN(2) == 0 {
				return set, []ReservationModelField{ReservationModelEncodeProfiles}
			}
			return set, nil
		case 1:
			return append(set, ReservationModelSet{Field: ReservationModelEncodeProfiles, Value: []string{}}), nil
		default:
			return append(set, ReservationModelSet{Field: ReservationModelEncodeProfiles, Value: []string{"h264"}}), nil
		}
	case 3: // 1〜2 フィールドを reset する。
		perm := rng.Perm(len(fields))
		nReset := 1 + rng.IntN(2)
		var reset []ReservationModelField
		for _, i := range perm[:nReset] {
			reset = append(reset, fields[i])
		}
		return nil, reset
	default: // encodeProfiles だけを設定（空配列を含む）するか reset する。
		if rng.IntN(2) == 0 {
			return []ReservationModelSet{randomReservationSet(rng, ReservationModelEncodeProfiles)}, nil
		}
		return nil, []ReservationModelField{ReservationModelEncodeProfiles}
	}
}

func randomReservationSet(rng *rand.Rand, field ReservationModelField) ReservationModelSet {
	switch field {
	case ReservationModelPriority:
		return ReservationModelSet{Field: field, Value: 1 + rng.IntN(5)}
	case ReservationModelFilenameTemplate:
		return ReservationModelSet{Field: field, Value: []string{"{{.Title}}", "rec/{{.Title}}"}[rng.IntN(2)]}
	case ReservationModelKeepOriginal:
		return ReservationModelSet{Field: field, Value: []string{"always", "until_encoded"}[rng.IntN(2)]}
	default:
		return ReservationModelSet{Field: field, Value: [][]string{{}, {"h264"}, {"h264", "aac"}}[rng.IntN(3)]}
	}
}

// pickWeighted は重みに比例して添字を返す。
func pickWeighted(rng *rand.Rand, weights []int) int {
	total := 0
	for _, w := range weights {
		total += w
	}
	r := rng.IntN(total)
	for i, w := range weights {
		if r < w {
			return i
		}
		r -= w
	}
	return len(weights) - 1
}

// reproPackage は skip 段上の呼び出し元のファイルから、そのパッケージを go test の引数の形で返す。
// 呼び出し元の RunReservationModel から見て skip=2 がアダプタのテストになる。
func reproPackage(skip int) string {
	_, file, _, ok := runtime.Caller(skip)
	if !ok {
		return "<adapter package>"
	}
	dir := filepath.ToSlash(filepath.Dir(file))
	i := strings.LastIndex(dir, "/internal/")
	if i < 0 {
		return "<adapter package>"
	}
	return "." + dir[i:]
}
