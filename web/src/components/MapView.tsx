import { useEffect, useRef, useState } from "react";
import {
  Map as MlMap,
  Marker,
  NavigationControl,
  LngLatBounds,
  setWorkerUrl,
  type StyleSpecification,
  type GeoJSONSource,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// Let Vite bundle MapLibre's worker (and its shared chunk) as one module worker, in dev and build.
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { STATUS_MAP_COLOR, initials } from "../lib/format";
import type { OrderStatus, Zone } from "../lib/types";

// Basemap: OpenFreeMap "Positron" (free, no key; OpenStreetMap data under ODbL, attribution shown
// by the map control). When it cannot load, or the workspace chose it, the map switches to a
// schematic style: same coordinates and scale, no streets, clearly labelled.
const OPENFREEMAP = "https://tiles.openfreemap.org/styles/positron";

export interface MapOrder {
  id: string;
  ref: string;
  lat: number;
  lng: number;
  status: OrderStatus;
  faded?: boolean;
}

export interface MapDriver {
  id: string;
  name: string;
  lat: number;
  lng: number;
  freshness: "live" | "recent" | "stale";
  tag?: string;
}

export interface MapRoute {
  start: { lat: number; lng: number };
  stops: { lat: number; lng: number; seq: number; late?: boolean; ref: string }[];
}

interface Props {
  basemap: "openfreemap" | "schematic";
  zones?: Zone[];
  orders?: MapOrder[];
  drivers?: MapDriver[];
  route?: MapRoute | null;
  selectedOrderId?: string | null;
  selectedDriverId?: string | null;
  onSelectOrder?: (id: string) => void;
  onSelectDriver?: (id: string) => void;
  /** Change this value to re-fit the view to the current data. */
  fitKey?: string;
  /** Pin shown while picking a point, and the handler for a map click. */
  pick?: { lat: number; lng: number } | null;
  onPick?: (p: { lat: number; lng: number }) => void;
  label: string;
}

const MELBOURNE: [number, number] = [144.985, -37.785];
setWorkerUrl(workerUrl);

function schematicStyle(): StyleSpecification {
  const lines: GeoJSON.Feature[] = [];
  for (let x = 144.8; x <= 145.2001; x += 0.02)
    lines.push({
      type: "Feature",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [x, -37.95],
          [x, -37.6],
        ],
      },
    });
  for (let y = -37.95; y <= -37.5999; y += 0.02)
    lines.push({
      type: "Feature",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [144.8, y],
          [145.2, y],
        ],
      },
    });
  return {
    version: 8,
    sources: { grid: { type: "geojson", data: { type: "FeatureCollection", features: lines } } },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#efeee9" } },
      { id: "grid", type: "line", source: "grid", paint: { "line-color": "#dfddd6", "line-width": 1 } },
    ],
  };
}

function fc(features: GeoJSON.Feature[]): GeoJSON.FeatureCollection {
  return { type: "FeatureCollection", features };
}

export function MapView(props: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const [ready, setReady] = useState(0); // bumps on every style load
  const [fallback, setFallback] = useState(false);
  const driverMarkers = useRef(new Map<string, Marker>());
  const stopMarkers = useRef<Marker[]>([]);
  const pickMarker = useRef<Marker | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const fitted = useRef<string | undefined>(undefined);

  const mode = props.basemap === "schematic" || fallback ? "schematic" : "openfreemap";

  // Create once.
  useEffect(() => {
    if (!el.current) return;
    const m = new MlMap({
      container: el.current,
      style: mode === "openfreemap" ? OPENFREEMAP : schematicStyle(),
      center: MELBOURNE,
      zoom: 11.6,
      attributionControl: { compact: true },
      cooperativeGestures: false,
      dragRotate: false,
      pitchWithRotate: false,
      maxZoom: 17,
      minZoom: 9,
    });
    m.touchZoomRotate.disableRotation();
    m.addControl(new NavigationControl({ showCompass: false }), "bottom-right");
    m.on("style.load", () => setReady((n) => n + 1));
    m.on("click", (e) => {
      if (!latest.current.onPick) return;
      latest.current.onPick({ lat: Number(e.lngLat.lat.toFixed(6)), lng: Number(e.lngLat.lng.toFixed(6)) });
    });
    let loadedOnce = false;
    m.on("load", () => (loadedOnce = true));
    m.on("error", (e) => {
      // A style or tile failure before the first load means the basemap is unreachable.
      const msg = String((e as unknown as { error?: { message?: string } }).error?.message ?? "");
      if (!loadedOnce && /fetch|load|Failed|NetworkError|style/i.test(msg)) setFallback(true);
    });
    // Offline after load: tiles stop arriving; switch to schematic so the map stays legible.
    const off = () => setFallback(true);
    window.addEventListener("offline", off);
    map.current = m;
    const markers = driverMarkers.current;
    return () => {
      window.removeEventListener("offline", off);
      markers.forEach((mk) => mk.remove());
      markers.clear();
      m.remove();
      map.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Basemap switch.
  const lastMode = useRef(mode);
  useEffect(() => {
    const m = map.current;
    if (!m || lastMode.current === mode) return;
    lastMode.current = mode;
    m.setStyle(mode === "openfreemap" ? OPENFREEMAP : schematicStyle());
  }, [mode]);

  // Add our layers after each style load.
  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    if (!m.getSource("zones")) {
      m.addSource("zones", { type: "geojson", data: fc([]) });
      m.addLayer({
        id: "zones-fill",
        type: "fill",
        source: "zones",
        paint: { "fill-color": "#1d2329", "fill-opacity": 0.025 },
      });
      m.addLayer({
        id: "zones-line",
        type: "line",
        source: "zones",
        paint: { "line-color": "#7d858c", "line-width": 1, "line-dasharray": [3, 2], "line-opacity": 0.6 },
      });
      m.addSource("route", { type: "geojson", data: fc([]) });
      m.addLayer({
        id: "route-casing",
        type: "line",
        source: "route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": "#ffffff", "line-width": 6 },
      });
      m.addLayer({
        id: "route-line",
        type: "line",
        source: "route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": "#1d2329", "line-width": 2.5, "line-dasharray": [2, 1.5] },
      });
      m.addSource("orders", { type: "geojson", data: fc([]) });
      const color: unknown[] = ["match", ["get", "status"]];
      for (const [k, v] of Object.entries(STATUS_MAP_COLOR)) color.push(k, v);
      color.push("#7c838a");
      m.addLayer({
        id: "orders-halo",
        type: "circle",
        source: "orders",
        filter: ["==", ["get", "selected"], true],
        paint: {
          "circle-radius": 13,
          "circle-color": "#c2410c",
          "circle-opacity": 0.22,
          "circle-stroke-color": "#c2410c",
          "circle-stroke-width": 2,
        },
      });
      m.addLayer({
        id: "orders",
        type: "circle",
        source: "orders",
        paint: {
          "circle-radius": ["case", ["==", ["get", "status"], "pending"], 6.5, 6],
          "circle-color": ["case", ["==", ["get", "status"], "pending"], "#ffffff", color as never],
          "circle-stroke-color": ["case", ["==", ["get", "status"], "pending"], "#4f565d", "#ffffff"],
          "circle-stroke-width": ["case", ["==", ["get", "status"], "pending"], 2.25, 1.75],
          "circle-opacity": ["case", ["get", "faded"], 0.45, 1],
          "circle-stroke-opacity": ["case", ["get", "faded"], 0.45, 1],
        },
      });
      m.on("click", "orders", (e) => {
        const id = e.features?.[0]?.properties?.id;
        if (id) latest.current.onSelectOrder?.(String(id));
      });
      m.on("mouseenter", "orders", () => (m.getCanvas().style.cursor = "pointer"));
      m.on("mouseleave", "orders", () => (m.getCanvas().style.cursor = ""));
    }
    setData();
  }, [ready]);

  function setData() {
    const m = map.current;
    const p = latest.current;
    if (!m || !m.getSource("orders")) return;
    (m.getSource("zones") as GeoJSONSource).setData(
      fc((p.zones ?? []).map((z) => ({ type: "Feature", properties: { code: z.code }, geometry: z.boundary }))),
    );
    (m.getSource("orders") as GeoJSONSource).setData(
      fc(
        (p.orders ?? []).map((o) => ({
          type: "Feature",
          properties: { id: o.id, status: o.status, faded: !!o.faded, selected: o.id === p.selectedOrderId },
          geometry: { type: "Point", coordinates: [o.lng, o.lat] },
        })),
      ),
    );
    const r = p.route;
    (m.getSource("route") as GeoJSONSource).setData(
      fc(
        r && r.stops.length
          ? [
              {
                type: "Feature",
                properties: {},
                geometry: {
                  type: "LineString",
                  coordinates: [[r.start.lng, r.start.lat], ...r.stops.map((s) => [s.lng, s.lat])],
                },
              },
            ]
          : [],
      ),
    );
    // Route stop numbers as DOM markers (no glyph dependency, works on the schematic style).
    stopMarkers.current.forEach((mk) => mk.remove());
    stopMarkers.current = [];
    if (r) {
      const start = document.createElement("div");
      start.className = "seq";
      start.style.background = "#fff";
      start.style.color = "#1d2329";
      start.style.border = "2px solid #1d2329";
      start.title = "Route start";
      start.textContent = "S";
      stopMarkers.current.push(new Marker({ element: start }).setLngLat([r.start.lng, r.start.lat]).addTo(m));
      for (const s of r.stops) {
        const d = document.createElement("div");
        d.className = `seq ${s.late ? "is-late" : ""}`;
        d.textContent = String(s.seq);
        d.title = `${s.seq}. ${s.ref}${s.late ? " (late)" : ""}`;
        stopMarkers.current.push(new Marker({ element: d }).setLngLat([s.lng, s.lat]).addTo(m));
      }
    }
    // Picked point.
    if (p.pick) {
      if (!pickMarker.current)
        pickMarker.current = new Marker({ color: "#c2410c" }).setLngLat([p.pick.lng, p.pick.lat]).addTo(m);
      else pickMarker.current.setLngLat([p.pick.lng, p.pick.lat]);
      if (p.onPick) m.getCanvas().style.cursor = "crosshair";
    } else if (pickMarker.current) {
      pickMarker.current.remove();
      pickMarker.current = null;
    }
    // Driver markers.
    const seen = new Set<string>();
    for (const d of p.drivers ?? []) {
      seen.add(d.id);
      let mk = driverMarkers.current.get(d.id);
      if (!mk) {
        const node = document.createElement("button");
        node.type = "button";
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          latest.current.onSelectDriver?.(d.id);
        });
        mk = new Marker({ element: node }).setLngLat([d.lng, d.lat]).addTo(m);
        driverMarkers.current.set(d.id, mk);
      } else {
        mk.setLngLat([d.lng, d.lat]);
      }
      const node = mk.getElement() as HTMLButtonElement;
      node.className = `drv-marker is-${d.freshness} ${p.selectedDriverId === d.id ? "is-selected" : ""}`;
      // The accessible name starts with the visible text (initials and tag) so speech input matches.
      node.setAttribute(
        "aria-label",
        `${initials(d.name)}${d.tag ? ` ${d.tag}` : ""}: ${d.name}${d.freshness === "stale" ? ", position stale" : ""}`,
      );
      node.innerHTML = "";
      node.append(initials(d.name));
      if (d.tag) {
        const t = document.createElement("span");
        t.className = "tag";
        t.textContent = d.tag;
        node.append(t);
      }
    }
    for (const [id, mk] of driverMarkers.current) {
      if (!seen.has(id)) {
        mk.remove();
        driverMarkers.current.delete(id);
      }
    }
    // Fit once per fitKey.
    if (p.fitKey !== undefined && fitted.current !== p.fitKey) {
      const b = new LngLatBounds();
      let n = 0;
      for (const o of p.orders ?? []) {
        b.extend([o.lng, o.lat]);
        n++;
      }
      for (const d of p.drivers ?? []) {
        b.extend([d.lng, d.lat]);
        n++;
      }
      if (p.pick) {
        b.extend([p.pick.lng, p.pick.lat]);
        n++;
      }
      if (r) {
        b.extend([r.start.lng, r.start.lat]);
        for (const s of r.stops) b.extend([s.lng, s.lat]);
        n += r.stops.length + 1;
      }
      if (n > 1) {
        m.fitBounds(b, { padding: 56, maxZoom: 14, duration: 0 });
        fitted.current = p.fitKey;
      } else if (n === 1) {
        m.jumpTo({ center: b.getCenter(), zoom: 13.5 });
        fitted.current = p.fitKey;
      }
    }
  }

  useEffect(() => {
    if (ready) setData();
  });

  return (
    <div className="map" role="region" aria-label={props.label}>
      <div ref={el} style={{ position: "absolute", inset: 0 }} />
      {mode === "schematic" && (
        <div className="map-card" style={{ position: "absolute", left: 12, bottom: 12, zIndex: 3, maxWidth: 260 }}>
          <strong style={{ color: "var(--ink)" }}>Schematic view.</strong>{" "}
          {fallback ? "Basemap tiles could not load. " : ""}Positions are to scale; streets are not shown.
        </div>
      )}
    </div>
  );
}
