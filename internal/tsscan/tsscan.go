// Package tsscan is the transport-stream adapter for the common original
// inspection. The job, convergence, and target identity checks live in
// internal/inspection; this package only parses TS bytes and writes the
// TS-specific detail rows.
package tsscan

import (
	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/store"
)

// InspectorName is the stable key recorded in media_asset_inspections.inspector
// for the transport-stream detail rows.
const InspectorName = "ts"

// ScanArgs identifies an original to inspect. It is the shared inspection args;
// the alias keeps the TS package's callers and tests independent of the move.
type ScanArgs = inspection.ScanArgs

// ReconcileArgs requests one page of originals that need an inspection.
type ReconcileArgs = inspection.ReconcileArgs

// Stores is the TS adapter's persistence contract.
type Stores struct {
	Media store.TSInspection
}
