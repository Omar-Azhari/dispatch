package routing

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Omar-Azhari/dispatch/api/internal/geo"
)

// Source describes where distances and durations came from. It travels with every plan so the
// UI can say exactly what kind of estimate it is showing.
type Source struct {
	Kind         string  `json:"kind"` // "straight_line_estimate" or "osrm_road_network"
	Label        string  `json:"label"`
	SpeedKmh     float64 `json:"speed_kmh,omitempty"`
	DetourFactor float64 `json:"detour_factor,omitempty"`
	Fallback     string  `json:"fallback,omitempty"` // set when a configured road router failed
	Traffic      bool    `json:"traffic"`
}

type Estimator interface {
	Matrix(ctx context.Context, pts []geo.Point) (Matrix, Source, error)
}

// StraightLine estimates distance as great-circle distance multiplied by a detour factor, and
// duration from an assumed average speed. It is not a road route and knows nothing about traffic.
type StraightLine struct {
	SpeedKmh     float64
	DetourFactor float64
}

var DefaultStraightLine = StraightLine{SpeedKmh: 25, DetourFactor: 1.3}

func (s StraightLine) Source() Source {
	return Source{
		Kind:         "straight_line_estimate",
		Label:        fmt.Sprintf("Straight-line estimate: great-circle distance × %.2f detour factor at %.0f km/h. Not a road route; no traffic.", s.DetourFactor, s.SpeedKmh),
		SpeedKmh:     s.SpeedKmh,
		DetourFactor: s.DetourFactor,
	}
}

func (s StraightLine) Matrix(_ context.Context, pts []geo.Point) (Matrix, Source, error) {
	n := len(pts)
	m := Matrix{Dist: make([][]float64, n), Dur: make([][]float64, n)}
	mps := s.SpeedKmh * 1000 / 3600
	for i := range pts {
		m.Dist[i] = make([]float64, n)
		m.Dur[i] = make([]float64, n)
		for j := range pts {
			if i == j {
				continue
			}
			d := geo.HaversineM(pts[i], pts[j]) * s.DetourFactor
			m.Dist[i][j] = d
			m.Dur[i][j] = d / mps
		}
	}
	return m, s.Source(), nil
}

// OSRM calls an OSRM /table service. It must be explicitly configured (OSRM_URL); on any error
// or timeout it falls back to the straight-line estimator and records why.
type OSRM struct {
	BaseURL  string
	Profile  string
	Timeout  time.Duration
	Client   *http.Client
	Fallback StraightLine
}

type osrmTable struct {
	Code      string      `json:"code"`
	Message   string      `json:"message"`
	Durations [][]float64 `json:"durations"`
	Distances [][]float64 `json:"distances"`
}

func (o OSRM) Matrix(ctx context.Context, pts []geo.Point) (Matrix, Source, error) {
	m, err := o.table(ctx, pts)
	if err == nil {
		return m, Source{Kind: "osrm_road_network", Label: "Road network distances and free-flow durations from the configured OSRM server. No live traffic.", Traffic: false}, nil
	}
	fm, fs, _ := o.Fallback.Matrix(ctx, pts)
	fs.Fallback = "Road routing unavailable (" + err.Error() + "); showing straight-line estimates."
	return fm, fs, nil
}

func (o OSRM) table(ctx context.Context, pts []geo.Point) (Matrix, error) {
	if len(pts) > 100 {
		return Matrix{}, fmt.Errorf("too many points for one table request")
	}
	coords := make([]string, len(pts))
	for i, p := range pts {
		coords[i] = fmt.Sprintf("%.6f,%.6f", p.Lng, p.Lat)
	}
	profile := o.Profile
	if profile == "" {
		profile = "driving"
	}
	u := strings.TrimRight(o.BaseURL, "/") + "/table/v1/" + url.PathEscape(profile) + "/" + strings.Join(coords, ";") + "?annotations=distance,duration"
	timeout := o.Timeout
	if timeout == 0 {
		timeout = 3 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return Matrix{}, err
	}
	client := o.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return Matrix{}, fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Matrix{}, fmt.Errorf("status %d", resp.StatusCode)
	}
	var t osrmTable
	if err := json.NewDecoder(http.MaxBytesReader(nil, resp.Body, 4<<20)).Decode(&t); err != nil {
		return Matrix{}, fmt.Errorf("decode: %w", err)
	}
	if t.Code != "Ok" {
		return Matrix{}, fmt.Errorf("osrm code %s: %s", t.Code, t.Message)
	}
	n := len(pts)
	if len(t.Durations) != n || len(t.Distances) != n {
		return Matrix{}, fmt.Errorf("unexpected matrix size")
	}
	for i := 0; i < n; i++ {
		if len(t.Durations[i]) != n || len(t.Distances[i]) != n {
			return Matrix{}, fmt.Errorf("unexpected matrix row size")
		}
	}
	return Matrix{Dist: t.Distances, Dur: t.Durations}, nil
}
