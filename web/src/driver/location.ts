import { useEffect } from "react";
import { api } from "../lib/api";
import { newEventId } from "./queue";

interface Fix {
  event_id: string;
  recorded_at: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  speed_mps: number | null;
  heading_deg: number | null;
}

const SEND_EVERY_MS = 15_000;
const MAX_BUFFER = 50;

/**
 * Foreground-only device location. Runs only while `active` is true (an active shift whose
 * driver chose "This device" and consented) and the page is open. There is no background
 * tracking: closing or hiding the tab stops updates. Positions are ephemeral, so when offline
 * only the latest 50 are kept and older ones are dropped rather than queued forever.
 */
export function useDeviceLocation(active: boolean) {
  useEffect(() => {
    if (!active || !("geolocation" in navigator)) return;
    let buffer: Fix[] = [];
    let watch: number | null = null;
    const startWatch = () => {
      if (watch !== null) return;
      watch = navigator.geolocation.watchPosition(
        (p) => {
          buffer.push({
            event_id: newEventId(),
            recorded_at: new Date(p.timestamp).toISOString(),
            lat: p.coords.latitude,
            lng: p.coords.longitude,
            accuracy_m: p.coords.accuracy ?? null,
            speed_mps: p.coords.speed ?? null,
            heading_deg: p.coords.heading ?? null,
          });
          if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER);
        },
        () => {
          /* permission denied or unavailable: nothing is sent */
        },
        { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 },
      );
    };
    const stopWatch = () => {
      if (watch !== null) navigator.geolocation.clearWatch(watch);
      watch = null;
    };
    const flush = async () => {
      if (!buffer.length || !navigator.onLine) return;
      const batch = buffer;
      buffer = [];
      try {
        await api.post("/api/v1/driver/locations", { events: batch });
      } catch {
        // Keep the newest fixes for the next attempt; event ids make resends safe.
        buffer = [...batch, ...buffer].slice(-MAX_BUFFER);
      }
    };
    const vis = () => (document.hidden ? stopWatch() : startWatch());
    startWatch();
    document.addEventListener("visibilitychange", vis);
    const timer = setInterval(() => void flush(), SEND_EVERY_MS);
    return () => {
      stopWatch();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", vis);
      void flush();
    };
  }, [active]);
}
