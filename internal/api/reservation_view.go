package api

// PoC（#2417 B 案）: 予約画面の集計をサーバーで作り、詳細はページ分だけ返す。
// 計測用の試作で、MySQL・Web・契約テストは持たない。

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"sort"
	"time"

	"github.com/fetburner/rokuban/internal/capacity"
	"github.com/fetburner/rokuban/internal/store"
)

type reservationViewReader interface {
	ReadReservationView(
		ctx context.Context,
		grouping store.ReservationPageGrouping,
		pick func([]store.ReservationPageMember) ([]store.ReservationPageKey, error),
	) ([]store.ReservationPageMember, []store.ReservationDetails, error)
}

var errStaleReservationView = errors.New("reservation view cursor is stale")

type reservationViewParams struct {
	Grouping string `json:"g"`
	TZ       string `json:"z"`
	RuleID   *int64 `json:"r,omitempty"`
	Only     string `json:"o,omitempty"`
	Group    string `json:"k,omitempty"`
	Limit    int    `json:"l"`
}

type reservationViewCursor struct {
	V        int                   `json:"v"`
	Params   reservationViewParams `json:"p"`
	Offset   int                   `json:"n"`
	Revision []byte                `json:"h"`
}

type viewVerdict uint8

const (
	viewScheduled viewVerdict = iota
	viewNotRecorded
	viewSkipExcluded
	viewSkipDuplicate
	viewShortfall
)

type viewGroup struct {
	key     string
	series  *string
	title   string
	members []int // members のインデックス。開始時刻順。
	next    int
	badges  ReservationViewBadges
	worst   int // overages のインデックス。無ければ -1。
}

type viewResult struct {
	revision  []byte
	summary   *ReservationViewSummary
	groups    []viewGroupWithAPI // シリーズ表示でグループを返すときのページ分
	pageKeys  []store.ReservationPageKey
	total     int // ページ分割の対象件数（行またはグループ）
	seriesFor map[store.ReservationPageKey]*string
}

// ListReservationView serves the PoC endpoint.
func (h *Server) ListReservationView(ctx context.Context, request ListReservationViewRequestObject) (ListReservationViewResponseObject, error) {
	reader, ok := h.reservationStore.(reservationViewReader)
	if !ok {
		return nil, errors.New("reservation view is not supported by this store")
	}
	p := request.Params
	params := reservationViewParams{Grouping: "time", TZ: "UTC", Limit: store.MaxReservationPageSize}
	if p.Grouping != nil {
		params.Grouping = string(*p.Grouping)
	}
	if p.Tz != nil {
		params.TZ = *p.Tz
	}
	params.RuleID = p.RuleId
	if p.Only != nil {
		params.Only = string(*p.Only)
	}
	if p.Group != nil {
		params.Group = *p.Group
	}
	if p.Limit != nil {
		params.Limit = *p.Limit
	}
	var cursor *reservationViewCursor
	if p.Cursor != nil {
		decoded, err := decodeReservationViewCursor(*p.Cursor)
		if err != nil {
			//nolint:nilerr // a malformed cursor is a client error
			return ListReservationView400JSONResponse{Error: "invalid cursor"}, nil
		}
		// 続きでは条件をカーソルから取る。ページの途中で条件を変えさせない。
		cursor, params = &decoded, decoded.Params
	}
	if params.Limit < 1 || params.Limit > store.MaxReservationPageSize {
		return ListReservationView400JSONResponse{Error: "limit out of range"}, nil
	}
	if params.Grouping != "time" && params.Grouping != "series" {
		return ListReservationView400JSONResponse{Error: "grouping must be time or series"}, nil
	}
	if params.Group != "" && params.Grouping != "series" {
		return ListReservationView400JSONResponse{Error: "group requires grouping=series"}, nil
	}
	loc, err := time.LoadLocation(params.TZ)
	if err != nil {
		//nolint:nilerr // an unknown time zone is a client error
		return ListReservationView400JSONResponse{Error: "unknown tz"}, nil
	}

	overages, capErr := capacity.LoadAllSites(ctx, h.capacityStore)
	capacityOK := capErr == nil
	if !capacityOK {
		overages = nil
	}

	offset := 0
	if cursor != nil {
		offset = cursor.Offset
	}
	var result viewResult
	_, details, err := reader.ReadReservationView(ctx, store.ReservationPageGrouping(params.Grouping),
		func(members []store.ReservationPageMember) ([]store.ReservationPageKey, error) {
			result = computeReservationView(members, overages, capacityOK, params, loc, offset, cursor == nil)
			if cursor != nil && !bytes.Equal(cursor.Revision, result.revision) {
				return nil, errStaleReservationView
			}
			return result.pageKeys, nil
		})
	if errors.Is(err, errStaleReservationView) {
		return ListReservationView409JSONResponse{Error: "reservations changed while loading; restart from the first page"}, nil
	}
	if err != nil {
		return nil, err
	}

	response := ReservationView{Items: make([]Reservation, 0, len(details)), Groups: []ReservationViewGroup{}}
	for _, row := range details {
		if result.seriesFor != nil {
			row.Series = result.seriesFor[store.ReservationPageKey{Site: row.Reservation.Site, ProgramID: row.Reservation.ProgramID}]
		}
		item, err := reservationFromRow(row)
		if err != nil {
			return nil, err
		}
		response.Items = append(response.Items, item)
	}
	response.Summary = result.summary
	if result.summary != nil {
		result.summary.Overages = apiOverages(overages)
	}
	if len(result.groups) > 0 {
		response.Groups = make([]ReservationViewGroup, 0, len(result.groups))
		// computeReservationView が members を持ち越さないよう、グループは API 型へ変換済みで返す。
		for _, group := range result.groups {
			response.Groups = append(response.Groups, group.api)
		}
	}
	if offset+params.Limit < result.total {
		token, err := encodeReservationViewCursor(reservationViewCursor{
			V: 1, Params: params, Offset: offset + params.Limit, Revision: result.revision,
		})
		if err != nil {
			return nil, err
		}
		response.NextCursor = &token
	}
	return ListReservationView200JSONResponse(response), nil
}

func computeReservationView(
	members []store.ReservationPageMember,
	overages []capacity.Overage,
	capacityOK bool,
	params reservationViewParams,
	loc *time.Location,
	offset int,
	first bool,
) viewResult {
	verdicts := make([]viewVerdict, len(members))
	worst := make([]int, len(members))
	for i := range members {
		verdicts[i], worst[i] = reservationViewVerdict(&members[i], overages, capacityOK)
	}

	ruleCounts := map[int64]int64{}
	sites := map[string]struct{}{}
	var displayed []int
	var allCount, attentionCount int64
	for i := range members {
		m := &members[i]
		sites[m.Site] = struct{}{}
		if m.RuleID != nil {
			ruleCounts[*m.RuleID]++
		}
		if params.RuleID != nil && (m.RuleID == nil || *m.RuleID != *params.RuleID) {
			continue
		}
		allCount++
		attention := verdicts[i] == viewNotRecorded || verdicts[i] == viewShortfall
		if attention {
			attentionCount++
		}
		if params.Only == "attention" && !attention {
			continue
		}
		displayed = append(displayed, i)
	}

	result := viewResult{revision: reservationViewRevision(members, overages, capacityOK)}
	var summary *ReservationViewSummary
	if first {
		summary = &ReservationViewSummary{
			AllCount:       allCount,
			DisplayedCount: int64(len(displayed)),
			Attention:      ReservationViewAttention{Status: Ok, Count: attentionCount},
			Rules:          make([]ReservationViewRuleCount, 0, len(ruleCounts)),
			Days:           []ReservationViewDayCount{},
			Sites:          make([]string, 0, len(sites)),
		}
		if !capacityOK {
			summary.Attention.Status = Unavailable
		}
		for id, count := range ruleCounts {
			summary.Rules = append(summary.Rules, ReservationViewRuleCount{RuleId: id, Count: count})
		}
		sort.Slice(summary.Rules, func(a, b int) bool { return summary.Rules[a].RuleId < summary.Rules[b].RuleId })
		for site := range sites {
			summary.Sites = append(summary.Sites, site)
		}
		sort.Strings(summary.Sites)
		result.summary = summary
	}

	pageOf := func(n int) (int, int) {
		lo := min(offset, n)
		return lo, min(lo+params.Limit, n)
	}
	keysOf := func(indices []int) []store.ReservationPageKey {
		keys := make([]store.ReservationPageKey, 0, len(indices))
		for _, i := range indices {
			keys = append(keys, store.ReservationPageKey{Site: members[i].Site, ProgramID: members[i].ProgramID})
		}
		return keys
	}

	if params.Grouping == "time" {
		if summary != nil {
			for _, i := range displayed {
				date := members[i].StartAt.In(loc).Format(time.DateOnly)
				if n := len(summary.Days); n > 0 && summary.Days[n-1].Date == date {
					summary.Days[n-1].Count++
				} else {
					summary.Days = append(summary.Days, ReservationViewDayCount{Date: date, Count: 1})
				}
			}
		}
		lo, hi := pageOf(len(displayed))
		result.total = len(displayed)
		result.pageKeys = keysOf(displayed[lo:hi])
		return result
	}

	groups := groupReservationView(members, displayed, verdicts, worst, overages)
	if summary != nil {
		count := int64(len(groups))
		summary.GroupCount = &count
	}
	if params.Group != "" {
		var episodes []int
		for _, group := range groups {
			if group.key == params.Group {
				episodes = group.members
				break
			}
		}
		lo, hi := pageOf(len(episodes))
		result.total = len(episodes)
		result.pageKeys = keysOf(episodes[lo:hi])
		result.seriesFor = make(map[store.ReservationPageKey]*string, hi-lo)
		for _, i := range episodes[lo:hi] {
			result.seriesFor[store.ReservationPageKey{Site: members[i].Site, ProgramID: members[i].ProgramID}] = members[i].Series
		}
		return result
	}
	lo, hi := pageOf(len(groups))
	result.total = len(groups)
	for _, group := range groups[lo:hi] {
		group.api = ReservationViewGroup{
			Key: group.key, Series: group.series, Title: group.title, Count: int64(len(group.members)),
			Next: apiPageMember(members[group.next]), Badges: group.badges,
		}
		if group.worst >= 0 {
			target := apiOverage(overages[group.worst])
			group.api.CapacityTarget = &target
		}
		result.groups = append(result.groups, group)
	}
	return result
}

// reservationViewVerdict は web の reservationVerdict と同じ優先順で結論を決める。
// 容量不足のとき、交差する超過区間のうち不足本数が最大のもの（同数なら先頭）を返す。
func reservationViewVerdict(m *store.ReservationPageMember, overages []capacity.Overage, capacityOK bool) (viewVerdict, int) {
	if m.State == "orphaned" {
		return viewNotRecorded, -1
	}
	if m.Skip {
		if m.DedupMatchRecordingID == nil {
			return viewSkipExcluded, -1
		}
		return viewSkipDuplicate, -1
	}
	if !capacityOK {
		return viewScheduled, -1
	}
	start := m.StartAt
	end := start.Add(time.Duration(m.DurationMs) * time.Millisecond)
	// overages は (Site, StartAt) 昇順で、同じ site の区間は重ならない（capacity.Compute の契約）。
	i := sort.Search(len(overages), func(i int) bool {
		o := &overages[i]
		return o.Site > m.Site || (o.Site == m.Site && o.EndAt.After(start))
	})
	worst := -1
	for ; i < len(overages) && overages[i].Site == m.Site && overages[i].StartAt.Before(end); i++ {
		if worst < 0 || overages[i].Shortfall > overages[worst].Shortfall {
			worst = i
		}
	}
	if worst < 0 {
		return viewScheduled, -1
	}
	return viewShortfall, worst
}

func groupReservationView(
	members []store.ReservationPageMember,
	displayed []int,
	verdicts []viewVerdict,
	worst []int,
	overages []capacity.Overage,
) []viewGroupWithAPI {
	byKey := map[string]int{}
	var groups []viewGroupWithAPI
	for _, i := range displayed {
		m := &members[i]
		var key string
		if m.Series == nil {
			key = fmt.Sprintf("reservation:%s:%d", m.Site, m.ProgramID)
		} else {
			key = "series:" + *m.Series
		}
		g, ok := byKey[key]
		if !ok {
			g = len(groups)
			byKey[key] = g
			groups = append(groups, viewGroupWithAPI{viewGroup: viewGroup{key: key, series: m.Series, next: -1, worst: -1}})
		}
		groups[g].members = append(groups[g].members, i)
	}
	for g := range groups {
		group := &groups[g].viewGroup
		first := group.members[0]
		group.title = members[first].Title
		if group.series != nil {
			group.title = *group.series
		}
		for _, i := range group.members {
			if group.next < 0 && !members[i].Skip {
				group.next = i
			}
			switch verdicts[i] {
			case viewNotRecorded:
				group.badges.NotRecorded++
			case viewSkipExcluded:
				group.badges.SkipExcluded++
			case viewSkipDuplicate:
				group.badges.SkipDuplicate++
			case viewShortfall:
				group.badges.CapacityShortfall++
				if group.worst < 0 || overages[worst[i]].Shortfall > overages[group.worst].Shortfall {
					group.worst = worst[i]
				}
			case viewScheduled:
			}
		}
		if group.next < 0 {
			group.next = first
		}
	}
	sort.SliceStable(groups, func(a, b int) bool {
		na, nb := members[groups[a].next].StartAt, members[groups[b].next].StartAt
		if !na.Equal(nb) {
			return na.Before(nb)
		}
		if groups[a].title != groups[b].title {
			return groups[a].title < groups[b].title
		}
		return groups[a].key < groups[b].key
	})
	return groups
}

type viewGroupWithAPI struct {
	viewGroup
	api ReservationViewGroup
}

// reservationViewRevision は集計・絞り込み・並びに効く入力を JSON を介さずに畳み込む。
func reservationViewRevision(members []store.ReservationPageMember, overages []capacity.Overage, capacityOK bool) []byte {
	h := sha256.New()
	var buf []byte
	writeString := func(s string) {
		buf = binary.AppendUvarint(buf[:0], uint64(len(s)))
		_, _ = h.Write(buf)
		_, _ = h.Write([]byte(s))
	}
	writeInt := func(v int64) {
		buf = binary.AppendVarint(buf[:0], v)
		_, _ = h.Write(buf)
	}
	writeOptInt := func(v *int64) {
		if v == nil {
			_, _ = h.Write([]byte{0})
			return
		}
		_, _ = h.Write([]byte{1})
		writeInt(*v)
	}
	writeBool := func(v bool) {
		if v {
			_, _ = h.Write([]byte{1})
		} else {
			_, _ = h.Write([]byte{0})
		}
	}
	writeBool(capacityOK)
	writeInt(int64(len(overages)))
	for _, o := range overages {
		writeString(o.Site)
		writeInt(o.StartAt.UnixNano())
		writeInt(o.EndAt.UnixNano())
		writeInt(int64(o.Shortfall))
		writeInt(int64(len(o.JammedTypes)))
		for _, t := range o.JammedTypes {
			writeString(t)
		}
	}
	writeInt(int64(len(members)))
	for i := range members {
		m := &members[i]
		writeString(m.Site)
		writeInt(m.ProgramID)
		writeInt(m.StartAt.UnixNano())
		writeInt(m.DurationMs)
		writeOptInt(m.RuleID)
		writeString(m.State)
		writeString(m.Source)
		writeBool(m.Skip)
		writeOptInt(m.DedupMatchRecordingID)
		writeString(m.Title)
		writeString(m.ServiceName)
		if m.Series == nil {
			_, _ = h.Write([]byte{0})
		} else {
			_, _ = h.Write([]byte{1})
			writeString(*m.Series)
		}
	}
	return sumHash(h)
}

func sumHash(h hash.Hash) []byte { return h.Sum(nil) }

func apiPageMember(m store.ReservationPageMember) ReservationPageMember {
	return ReservationPageMember{
		Site: m.Site, ProgramId: m.ProgramID,
		Source: ReservationPageMemberSource(m.Source), RuleId: m.RuleID,
		State: ReservationPageMemberState(m.State), Title: m.Title,
		ServiceName: m.ServiceName, StartAt: m.StartAt, DurationMs: m.DurationMs,
		Skip: m.Skip, Series: m.Series, DedupMatchRecordingId: m.DedupMatchRecordingID,
	}
}

func apiOverage(o capacity.Overage) CapacityOverage {
	jammed := make([]CapacityOverageJammedTypes, 0, len(o.JammedTypes))
	for _, t := range o.JammedTypes {
		jammed = append(jammed, CapacityOverageJammedTypes(t))
	}
	return CapacityOverage{Site: o.Site, StartAt: o.StartAt, EndAt: o.EndAt, Shortfall: o.Shortfall, JammedTypes: jammed}
}

func apiOverages(overages []capacity.Overage) []CapacityOverage {
	out := make([]CapacityOverage, 0, len(overages))
	for _, o := range overages {
		out = append(out, apiOverage(o))
	}
	return out
}

func encodeReservationViewCursor(cursor reservationViewCursor) (string, error) {
	data, err := json.Marshal(cursor)
	if err != nil {
		return "", fmt.Errorf("encoding reservation view cursor: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(data), nil
}

func decodeReservationViewCursor(token string) (reservationViewCursor, error) {
	if token == "" || len(token) > 4096 {
		return reservationViewCursor{}, errors.New("invalid cursor")
	}
	data, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return reservationViewCursor{}, errors.New("invalid cursor")
	}
	var cursor reservationViewCursor
	if err := json.Unmarshal(data, &cursor); err != nil {
		return reservationViewCursor{}, errors.New("invalid cursor")
	}
	if cursor.V != 1 || cursor.Offset < 1 || len(cursor.Revision) != sha256.Size {
		return reservationViewCursor{}, errors.New("invalid cursor")
	}
	return cursor, nil
}
