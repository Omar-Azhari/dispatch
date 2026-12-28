# ADR 0002: Heuristic route planning with explicit infeasibility, not an exact solver

Status: accepted, 2026-12-24

## Context

A dispatcher plans one driver's stops: typically 3 to 25, each with a time window and service time, inside a shift. They need an answer in well under a second. When a stop cannot be served, they need to see it and know why. The problem (TSP with time windows) is NP-hard. Exact methods (MILP, constraint programming) need a solver dependency and can take unbounded time, and a silent timeout gives no explanation.

## Decision

Plan with a deterministic heuristic:

1. A per-stop precheck from the start point (`window_unreachable`).
2. Nearest neighbour by earliest feasible arrival.
3. 2-opt, keeping only feasible improvements.
4. Cheapest feasible insertion repair for the leftovers (`infeasible_in_sequence`).

For 8 stops or fewer, also run an exact enumeration as a reference and label stops it cannot serve either (`not_served_by_optimum`).

Every plan is shown next to the current order (the baseline) with served, late, distance and finish time. The UI and API state that the plan is heuristic and not guaranteed optimal. Distances are a straight-line estimate (great-circle × detour factor at an assumed speed) unless an OSRM server is configured. The estimate source is part of every response.

## Consequences

- Fast and explainable. The comparison on fixed fixtures is in [route-comparison.md](../benchmarks/route-comparison.md). The heuristic matched the exact optimum on all three 8-stop fixtures there. That holds for those fixtures and that estimate only.
- No guarantee of optimality on larger sets, and no multi-vehicle optimisation. Assignment across drivers stays a dispatcher decision, helped by nearest-available ranking.
- Straight-line estimates ignore roads, turns and traffic. Times are labelled as estimates and must not be presented as live ETAs.
