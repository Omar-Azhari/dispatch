# Local API measurement (generated)

Run on 2026-12-28 10:54 GMT against http://127.0.0.1:8088, windows/amd64, 8 CPUs, go1.27.5. Client and server on the same machine. 200 orders created at about 10 per second while 25 WebSocket clients listened; 100 sync and 100 location requests followed. These numbers describe this run only. They are not throughput limits or production latency.

| Measurement | Samples | p50 ms | p95 ms | p99 ms | max ms | Errors or missing |
|---|---:|---:|---:|---:|---:|---:|
| POST /orders (create) | 200 | 11.0 | 98.6 | 246.8 | 383.8 | 0 |
| commit to WebSocket delivery (per socket) | 5000 | 4.1 | 81.3 | 280.6 | 365.7 | 0 |
| POST /driver/sync (1 event, rejected not_found) | 100 | 3.4 | 53.1 | 122.0 | 387.7 | 0 |
| POST /driver/locations (5 fixes) | 100 | 3.3 | 37.7 | 115.4 | 127.6 | 0 |

WebSocket delivery: 5000 of 5000 expected order.created events arrived within the collection window. Delivery time is measured from the HTTP response (after commit) to receipt, so it includes the outbox relay hop and can be slightly negative-biased by response transfer time.

A second run straight afterwards, on the same machine with the same background load, gave p95 values from 12 to 97 ms across the four rows. Treat these figures as rough: the tail varies a lot between runs on a shared development machine.
