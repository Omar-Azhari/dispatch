package routing

import (
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/Omar-Azhari/dispatch/api/internal/geo"
)

// Fixture is the on-disk format of the reproducible route comparison dataset
// (api/internal/routing/testdata/*.json). All locations are synthetic suburb-level points.
type Fixture struct {
	Name          string        `json:"name"`
	Description   string        `json:"description"`
	Timezone      string        `json:"timezone"`
	Start         FixturePlace  `json:"start"`
	StartAt       time.Time     `json:"start_at"`
	ShiftEnd      *time.Time    `json:"shift_end,omitempty"`
	Stops         []FixtureStop `json:"stops"`
	BaselineOrder []string      `json:"baseline_order"`
}

type FixturePlace struct {
	Label string  `json:"label"`
	Lat   float64 `json:"lat"`
	Lng   float64 `json:"lng"`
}

type FixtureStop struct {
	Reference   string    `json:"reference"`
	Label       string    `json:"label"`
	Lat         float64   `json:"lat"`
	Lng         float64   `json:"lng"`
	WindowStart time.Time `json:"window_start"`
	WindowEnd   time.Time `json:"window_end"`
	ServiceMin  int       `json:"service_min"`
}

func LoadFixture(path string) (Fixture, error) {
	var f Fixture
	b, err := os.ReadFile(path)
	if err != nil {
		return f, err
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return f, fmt.Errorf("%s: %w", path, err)
	}
	return f, nil
}

// Problem converts the fixture into a planner problem plus the baseline visiting order.
func (f Fixture) Problem() (Problem, []int, error) {
	loc, err := time.LoadLocation(f.Timezone)
	if err != nil {
		return Problem{}, nil, err
	}
	p := Problem{
		Start:      geo.Point{Lat: f.Start.Lat, Lng: f.Start.Lng},
		StartLabel: f.Start.Label,
		StartAt:    f.StartAt,
		Location:   loc,
	}
	if f.ShiftEnd != nil {
		p.ShiftEnd = *f.ShiftEnd
	}
	idx := map[string]int{}
	for i, s := range f.Stops {
		p.Stops = append(p.Stops, Stop{
			ID: s.Reference, Reference: s.Reference, Label: s.Label,
			Point:       geo.Point{Lat: s.Lat, Lng: s.Lng},
			WindowStart: s.WindowStart, WindowEnd: s.WindowEnd,
			Service: time.Duration(s.ServiceMin) * time.Minute,
		})
		idx[s.Reference] = i
	}
	var baseline []int
	for _, ref := range f.BaselineOrder {
		i, ok := idx[ref]
		if !ok {
			return p, nil, fmt.Errorf("baseline references unknown stop %s", ref)
		}
		baseline = append(baseline, i)
	}
	if len(baseline) == 0 {
		for i := range p.Stops {
			baseline = append(baseline, i)
		}
	}
	return p, baseline, nil
}

// Points returns the start followed by every stop, matching Matrix node numbering.
func (p Problem) Points() []geo.Point {
	pts := make([]geo.Point, 0, len(p.Stops)+1)
	pts = append(pts, p.Start)
	for _, s := range p.Stops {
		pts = append(pts, s.Point)
	}
	return pts
}
