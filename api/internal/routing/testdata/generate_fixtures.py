import json, sys, os, random
out = sys.argv[1]
places = {
 "CN": ("Carlton North, synthetic stop", -37.7840, 144.9720),
 "FN": ("Fitzroy North, synthetic stop", -37.7830, 144.9850),
 "NC": ("Northcote, synthetic stop", -37.7700, 144.9990),
 "TB": ("Thornbury, synthetic stop", -37.7550, 145.0050),
 "CB": ("Coburg, synthetic stop", -37.7440, 144.9640),
 "BE": ("Brunswick East, synthetic stop", -37.7700, 144.9780),
 "PV": ("Parkville, synthetic stop", -37.7850, 144.9500),
 "CW": ("Collingwood, synthetic stop", -37.8020, 144.9880),
 "CH": ("Clifton Hill, synthetic stop", -37.7890, 144.9950),
 "FZ": ("Fitzroy, synthetic stop", -37.7990, 144.9780),
 "BW": ("Brunswick West, synthetic stop", -37.7640, 144.9420),
 "PS": ("Pascoe Vale South, synthetic stop", -37.7400, 144.9450),
 "PR": ("Preston, synthetic stop", -37.7420, 145.0050),
 "AB": ("Abbotsford, synthetic stop", -37.8040, 145.0000),
 "KW": ("Kew, synthetic stop", -37.8060, 145.0300),
 "RM": ("Richmond, synthetic stop", -37.8180, 145.0000),
}
depot = {"label": "North Depot (synthetic)", "lat": -37.7670, "lng": 144.9600}
day = "2027-03-02"
def t(hm): return f"{day}T{hm}:00+11:00"
def stop(ref, key, ws, we, svc=5):
    l, la, ln = places[key]
    return {"reference": ref, "label": l, "lat": la, "lng": ln, "window_start": t(ws), "window_end": t(we), "service_min": svc}

f1 = {"name": "inner-north-8", "description": "Eight stops with wide windows. Baseline is the order the orders were created in, which criss-crosses the area.",
 "timezone": "Australia/Melbourne", "start": depot, "start_at": t("09:00"), "shift_end": t("17:00"),
 "stops": [stop("F1-101","CW","09:00","17:00"), stop("F1-102","CB","09:00","17:00"), stop("F1-103","FZ","09:00","17:00"),
           stop("F1-104","TB","09:00","17:00"), stop("F1-105","PV","09:00","17:00"), stop("F1-106","NC","09:00","17:00"),
           stop("F1-107","CN","09:00","17:00"), stop("F1-108","PR","09:00","17:00")],
 "baseline_order": []}
f2 = {"name": "tight-windows-8", "description": "Eight stops with staggered windows. F2-208 (Kew) has a window that closes before any vehicle could reach it from the depot, so the planner must report it as unreachable rather than drop it silently.",
 "timezone": "Australia/Melbourne", "start": depot, "start_at": t("09:00"), "shift_end": t("17:00"),
 "stops": [stop("F2-201","FN","10:30","11:30"), stop("F2-202","BE","09:00","09:45"), stop("F2-203","CH","11:00","12:00"),
           stop("F2-204","CB","09:30","10:30"), stop("F2-205","AB","12:00","13:00"), stop("F2-206","PV","09:00","12:00"),
           stop("F2-207","NC","10:00","11:00"), stop("F2-208","KW","09:00","09:15")],
 "baseline_order": []}
f3 = {"name": "short-shift-8", "description": "Eight stops, ten-minute service each, but the shift ends at 10:45. Some stops cannot fit and must be returned with a reason.",
 "timezone": "Australia/Melbourne", "start": depot, "start_at": t("09:00"), "shift_end": t("10:45"),
 "stops": [stop("F3-301","CW","09:00","17:00",10), stop("F3-302","CB","09:00","17:00",10), stop("F3-303","FZ","09:00","17:00",10),
           stop("F3-304","TB","09:00","17:00",10), stop("F3-305","PV","09:00","17:00",10), stop("F3-306","RM","09:00","17:00",10),
           stop("F3-307","CN","09:00","17:00",10), stop("F3-308","BW","09:00","17:00",10)],
 "baseline_order": []}
rng = random.Random(20270302)
keys = sorted(places)
stops = []
for i in range(24):
    k = keys[i % len(keys)]
    l, la, ln = places[k]
    la += rng.uniform(-0.004, 0.004); ln += rng.uniform(-0.004, 0.004)
    h = 9 + rng.randint(0, 5); w = rng.choice([2, 3, 4])
    stops.append({"reference": f"F4-{401+i}", "label": l, "lat": round(la, 5), "lng": round(ln, 5),
                  "window_start": t(f"{h:02d}:00"), "window_end": t(f"{min(h+w,18):02d}:00"), "service_min": 4})
f4 = {"name": "mixed-24", "description": "24 jittered stops with two- to four-hour windows, generated with a fixed seed (20270302). Too large for exhaustive search; compares baseline, nearest neighbour and nearest neighbour + 2-opt.",
 "timezone": "Australia/Melbourne", "start": depot, "start_at": t("09:00"), "shift_end": t("18:30"), "stops": stops, "baseline_order": []}
for f in (f1, f2, f3, f4):
    with open(os.path.join(out, f["name"] + ".json"), "w", encoding="utf-8") as fh:
        json.dump(f, fh, indent=2, ensure_ascii=False)
print("ok")
