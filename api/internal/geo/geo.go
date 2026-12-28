// Package geo provides the spherical approximations used by the route planner.
// Nearest-driver sorting and reports use PostGIS geography (spheroid) instead; the two agree to
// within roughly 0.5 % over city distances, which is far below the uncertainty of a straight-line
// estimate of a road trip.
package geo

import "math"

// EarthRadiusM is the IUGG mean Earth radius.
const EarthRadiusM = 6_371_008.8

type Point struct {
	Lat float64 `json:"lat"`
	Lng float64 `json:"lng"`
}

// HaversineM returns the great-circle distance in metres between two points.
func HaversineM(a, b Point) float64 {
	const rad = math.Pi / 180
	lat1, lat2 := a.Lat*rad, b.Lat*rad
	dLat := (b.Lat - a.Lat) * rad
	dLng := (b.Lng - a.Lng) * rad
	h := math.Sin(dLat/2)*math.Sin(dLat/2) + math.Cos(lat1)*math.Cos(lat2)*math.Sin(dLng/2)*math.Sin(dLng/2)
	return 2 * EarthRadiusM * math.Asin(math.Min(1, math.Sqrt(h)))
}

// Interpolate returns the point a fraction t (0..1) of the way from a to b along a straight
// line in lat/lng space. Over a few kilometres this is indistinguishable from the geodesic and is
// only used by the location simulator.
func Interpolate(a, b Point, t float64) Point {
	if t <= 0 {
		return a
	}
	if t >= 1 {
		return b
	}
	return Point{Lat: a.Lat + (b.Lat-a.Lat)*t, Lng: a.Lng + (b.Lng-a.Lng)*t}
}

// BearingDeg returns the initial bearing from a to b in degrees [0, 360).
func BearingDeg(a, b Point) float64 {
	const rad = math.Pi / 180
	lat1, lat2 := a.Lat*rad, b.Lat*rad
	dLng := (b.Lng - a.Lng) * rad
	y := math.Sin(dLng) * math.Cos(lat2)
	x := math.Cos(lat1)*math.Sin(lat2) - math.Sin(lat1)*math.Cos(lat2)*math.Cos(dLng)
	deg := math.Atan2(y, x) / rad
	return math.Mod(deg+360, 360)
}
