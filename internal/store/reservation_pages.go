package store

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"time"

	"github.com/fetburner/rokuban/internal/reservation"
)

type reservationPageProgramKey struct {
	site      string
	programID int64
}

// ValidateReservationPageRequest applies the contract common to both SQL stores.
func ValidateReservationPageRequest(request ReservationPageRequest) error {
	if request.Limit < 1 || request.Limit > MaxReservationPageSize {
		return fmt.Errorf("reservation page limit must be between 1 and %d", MaxReservationPageSize)
	}
	if request.Grouping != ReservationPageGroupingTime && request.Grouping != ReservationPageGroupingSeries {
		return fmt.Errorf("invalid reservation page grouping %q", request.Grouping)
	}
	if request.After == nil && len(request.ExpectedRevision) != 0 {
		return fmt.Errorf("reservation page revision supplied without a cursor")
	}
	if request.After != nil && len(request.ExpectedRevision) != sha256.Size {
		return fmt.Errorf("reservation page cursor is missing its revision")
	}
	return nil
}

// CheckReservationPageRevision rejects a continuation whose original index is stale.
func CheckReservationPageRevision(request ReservationPageRequest, revision []byte) error {
	if request.After != nil && !bytes.Equal(request.ExpectedRevision, revision) {
		return ErrStaleReservationPage
	}
	return nil
}

// AssembleReservationPage applies shared summary and next-cursor behavior after
// a dialect has checked the revision and read its bounded detail rows.
func AssembleReservationPage(
	request ReservationPageRequest,
	members []ReservationPageMember,
	revision []byte,
	details []ReservationDetails,
) ReservationPage {
	page := ReservationPage{Revision: revision}
	if request.After == nil {
		page.Members = members
		page.TotalCount = int64(len(members))
		page.CapacityWindowStart, page.CapacityWindowEnd = ReservationPageCapacityWindow(members)
		if request.Grouping == ReservationPageGroupingSeries {
			ReservationPageAttachSeries(members, details)
		}
	}
	if len(details) > request.Limit {
		details = details[:request.Limit]
		last := details[len(details)-1]
		page.Next = &ReservationPageKey{
			StartAt: last.Snapshot.StartAt, Site: last.Reservation.Site, ProgramID: last.Reservation.ProgramID,
		}
	}
	page.Items = details
	return page
}

// ReservationPageAttachSeries reuses the classified compact index for the
// rich rows on a series-mode first page. Both were read from the same snapshot.
func ReservationPageAttachSeries(members []ReservationPageMember, rows []ReservationDetails) {
	seriesByProgram := make(map[reservationPageProgramKey]*string, len(members))
	for _, member := range members {
		seriesByProgram[reservationPageProgramKey{site: member.Site, programID: member.ProgramID}] = member.Series
	}
	for i := range rows {
		rows[i].Series = seriesByProgram[reservationPageProgramKey{
			site: rows[i].Reservation.Site, programID: rows[i].Reservation.ProgramID,
		}]
	}
}

// ReservationPageState applies the same state precedence as the full
// reservation API: an observed missing recording outranks detached state.
func ReservationPageState(ruleID *int64, base []byte, neverRecorded bool) string {
	switch {
	case neverRecorded:
		return "orphaned"
	case ruleID == nil && len(base) > 0:
		return "detached"
	default:
		return "active"
	}
}

// ReservationPageSource is derived only from the user intent, matching the
// source reported by the full reservation API.
func ReservationPageSource(intentAction *string) string {
	if intentAction != nil && *intentAction == reservation.IntentRecord {
		return "manual"
	}
	return "rule"
}

// ReservationPageMemberFromDetails derives only the fields needed for global
// page summaries. Effective options use the same domain helper as the legacy
// full-row API so older override payloads retain identical semantics.
func ReservationPageMemberFromDetails(row ReservationDetails) (ReservationPageMember, error) {
	options, err := reservation.EffectiveOptions(row.Reservation.Base, row.Overrides, row.IntentAction)
	if err != nil {
		return ReservationPageMember{}, fmt.Errorf("resolving effective options for program %d: %w", row.Reservation.ProgramID, err)
	}
	return ReservationPageMember{
		Site:                  row.Reservation.Site,
		ProgramID:             row.Reservation.ProgramID,
		RuleID:                row.Reservation.RuleID,
		Source:                ReservationPageSource(row.IntentAction),
		State:                 ReservationPageState(row.Reservation.RuleID, row.Reservation.Base, row.NeverRecorded),
		Title:                 row.Snapshot.Title,
		ServiceName:           row.Snapshot.ServiceName,
		ChannelType:           row.Snapshot.ChannelType,
		StartAt:               row.Snapshot.StartAt,
		DurationMs:            row.Snapshot.DurationMs,
		Skip:                  options.IsSkipped(),
		Series:                row.Series,
		DedupMatchRecordingID: row.Reservation.DedupMatchRecordingID,
		DedupSimilarity:       row.Reservation.DedupSimilarity,
	}, nil
}

// ReservationPageCapacityWindow returns the full half-open reservation horizon.
// It is nil for both endpoints when there are no reservations.
func ReservationPageCapacityWindow(members []ReservationPageMember) (*time.Time, *time.Time) {
	if len(members) == 0 {
		return nil, nil
	}
	start := members[0].StartAt
	end := members[0].StartAt.Add(time.Duration(members[0].DurationMs) * time.Millisecond)
	for _, member := range members[1:] {
		if member.StartAt.Before(start) {
			start = member.StartAt
		}
		memberEnd := member.StartAt.Add(time.Duration(member.DurationMs) * time.Millisecond)
		if memberEnd.After(end) {
			end = memberEnd
		}
	}
	return &start, &end
}

// ReservationPageRevision hashes the ordered compact index and, in series
// mode, the rule inputs. It deliberately avoids hashing only row IDs: changes
// that alter filters, group membership, next-episode choice, or warning counts
// must invalidate an in-progress traversal too.
func ReservationPageRevision(
	grouping ReservationPageGrouping,
	rows []ReservationPageVersion,
	rules []ReservationPageRuleVersion,
) ([]byte, error) {
	h := sha256.New()
	encoder := json.NewEncoder(h)
	if err := encoder.Encode(grouping); err != nil {
		return nil, fmt.Errorf("encoding reservation page revision grouping: %w", err)
	}
	// Series mode fingerprints the raw EPG inputs and rule configuration below.
	// Keeping the derived series out of the row hash means continuations can
	// detect classifier changes without evaluating every reservation again.
	for _, row := range rows {
		row.Member.Series = nil
		if err := encoder.Encode(row); err != nil {
			return nil, fmt.Errorf("encoding reservation page revision row: %w", err)
		}
	}
	if grouping == ReservationPageGroupingSeries {
		for _, rule := range rules {
			if err := encoder.Encode(rule); err != nil {
				return nil, fmt.Errorf("encoding reservation page rule revision: %w", err)
			}
		}
	}
	return h.Sum(nil), nil
}
