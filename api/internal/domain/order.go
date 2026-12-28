// Package domain holds the pure rules of the dispatch model: the order state machine,
// input validation and the definitions shared by the API and the clients.
// Nothing here touches the database, so every rule is unit tested directly.
package domain

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
)

type Status string

const (
	StatusPending   Status = "pending"
	StatusAssigned  Status = "assigned"
	StatusEnRoute   Status = "en_route"
	StatusArrived   Status = "arrived"
	StatusDelivered Status = "delivered"
	StatusFailed    Status = "failed"
	StatusCancelled Status = "cancelled"
)

var AllStatuses = []Status{StatusPending, StatusAssigned, StatusEnRoute, StatusArrived, StatusDelivered, StatusFailed, StatusCancelled}

func ParseStatus(s string) (Status, bool) {
	for _, st := range AllStatuses {
		if string(st) == s {
			return st, true
		}
	}
	return "", false
}

func (s Status) Terminal() bool {
	return s == StatusDelivered || s == StatusFailed || s == StatusCancelled
}

// Active means the order is held by a driver and still needs work.
func (s Status) Active() bool {
	return s == StatusAssigned || s == StatusEnRoute || s == StatusArrived
}

// driverTransitions lists the only moves a driver may make on an order assigned to them.
var driverTransitions = map[Status][]Status{
	StatusAssigned: {StatusEnRoute},
	StatusEnRoute:  {StatusArrived, StatusFailed},
	StatusArrived:  {StatusDelivered, StatusFailed},
}

// CanDriverTransition reports whether a driver may move an order from one status to another.
func CanDriverTransition(from, to Status) bool {
	for _, s := range driverTransitions[from] {
		if s == to {
			return true
		}
	}
	return false
}

// NextDriverStatuses returns the statuses a driver can move to from the given status.
func NextDriverStatuses(from Status) []Status {
	return append([]Status(nil), driverTransitions[from]...)
}

// Dispatcher operations and the states in which they are allowed.
func CanAssign(s Status) bool   { return s == StatusPending }
func CanReassign(s Status) bool { return s == StatusAssigned || s == StatusEnRoute }
func CanUnassign(s Status) bool { return s == StatusAssigned }
func CanCancel(s Status) bool   { return !s.Terminal() }
func CanRequeue(s Status) bool  { return s == StatusFailed }

// CanEditStop reports whether the drop-off location and window may still change.
// Once a driver is travelling to the stop the dispatcher must reassign or cancel instead.
func CanEditStop(s Status) bool { return s == StatusPending || s == StatusAssigned }

type Priority string

const (
	PriorityStandard Priority = "standard"
	PriorityPriority Priority = "priority"
	PriorityUrgent   Priority = "urgent"
)

func ParsePriority(s string) (Priority, bool) {
	switch Priority(s) {
	case PriorityStandard, PriorityPriority, PriorityUrgent:
		return Priority(s), true
	}
	return "", false
}

// FailureReasons is the closed list a driver picks from when an attempt fails.
var FailureReasons = []string{
	"recipient_unavailable",
	"access_issue",
	"address_issue",
	"refused",
	"damaged",
	"unsafe_location",
	"vehicle_issue",
	"other",
}

func ValidFailureReason(r string) bool {
	for _, x := range FailureReasons {
		if x == r {
			return true
		}
	}
	return false
}

// CancelReasons is the closed list a dispatcher picks from when cancelling.
// MaxAttempts is how many delivery attempts an order may have (orders.attempt CHECK constraint).
const MaxAttempts = 10

var CancelReasons = []string{"customer_request", "duplicate", "address_invalid", "stock_issue", "other"}

func ValidCancelReason(r string) bool {
	for _, x := range CancelReasons {
		if x == r {
			return true
		}
	}
	return false
}

// ServiceArea is a bounding box the workspace accepts orders and positions in.
type ServiceArea struct {
	MinLat, MaxLat, MinLng, MaxLng float64
	Name                           string
}

// MelbourneMetro roughly covers greater Melbourne. It is a sanity check against typos
// (swapped lat/lng, a missing minus sign), not a precise service boundary.
var MelbourneMetro = ServiceArea{MinLat: -38.55, MaxLat: -37.40, MinLng: 144.40, MaxLng: 145.65, Name: "Greater Melbourne"}

// ValidateCoordinate checks that a point is a finite WGS84 coordinate inside the service area.
// It returns a field-level message, or "" when valid.
func ValidateCoordinate(lat, lng float64, area ServiceArea) string {
	if math.IsNaN(lat) || math.IsNaN(lng) || math.IsInf(lat, 0) || math.IsInf(lng, 0) {
		return "Coordinates must be finite numbers."
	}
	if lng >= area.MinLat && lng <= area.MaxLat && lat >= area.MinLng && lat <= area.MaxLng {
		return "Latitude and longitude look swapped."
	}
	if lat < -90 || lat > 90 {
		return "Latitude must be between -90 and 90."
	}
	if lng < -180 || lng > 180 {
		return "Longitude must be between -180 and 180."
	}
	if lat == 0 && lng == 0 {
		return "0,0 is not a valid drop-off location."
	}
	if lat < area.MinLat || lat > area.MaxLat || lng < area.MinLng || lng > area.MaxLng {
		return fmt.Sprintf("Location is outside the %s service area.", area.Name)
	}
	return ""
}

// WindowRules bound the delivery windows the API accepts.
type WindowRules struct {
	MinLength  time.Duration
	MaxLength  time.Duration
	MaxAhead   time.Duration
	AllowStale bool // seed data may create windows in the past
}

var DefaultWindowRules = WindowRules{MinLength: 15 * time.Minute, MaxLength: 12 * time.Hour, MaxAhead: 14 * 24 * time.Hour}

// ValidateWindow returns a message for the first rule broken, or "".
func ValidateWindow(start, end, now time.Time, r WindowRules) string {
	if start.IsZero() || end.IsZero() {
		return "Window start and end are required."
	}
	if !end.After(start) {
		return "Window end must be after window start."
	}
	if end.Sub(start) < r.MinLength {
		return fmt.Sprintf("Window must be at least %d minutes long.", int(r.MinLength.Minutes()))
	}
	if end.Sub(start) > r.MaxLength {
		return fmt.Sprintf("Window can be at most %d hours long.", int(r.MaxLength.Hours()))
	}
	if !r.AllowStale && !end.After(now) {
		return "Window has already closed."
	}
	if start.Sub(now) > r.MaxAhead {
		return fmt.Sprintf("Window can start at most %d days ahead.", int(r.MaxAhead.Hours()/24))
	}
	return ""
}

var referencePattern = regexp.MustCompile(`^[A-Z0-9-]{3,24}$`)

// NormalizeReference upper-cases and trims an order reference and validates its shape.
func NormalizeReference(s string) (string, string) {
	s = strings.ToUpper(strings.TrimSpace(s))
	if !referencePattern.MatchString(s) {
		return s, "Reference must be 3–24 characters: letters, digits and hyphens."
	}
	return s, ""
}

// OnTime reports whether a delivery happened inside its window. The window is inclusive at both
// ends. This is the definition used by every report.
func OnTime(deliveredAt, windowStart, windowEnd time.Time) bool {
	return !deliveredAt.Before(windowStart) && !deliveredAt.After(windowEnd)
}

// Freshness classifies the age of a driver's latest position.
type Freshness string

const (
	FreshLive   Freshness = "live"
	FreshRecent Freshness = "recent"
	FreshStale  Freshness = "stale"
)

func ClassifyFreshness(age time.Duration, liveFor, staleAfter time.Duration) Freshness {
	switch {
	case age <= liveFor:
		return FreshLive
	case age <= staleAfter:
		return FreshRecent
	default:
		return FreshStale
	}
}
