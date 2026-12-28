import { describe, expect, it } from "vitest";
import { fromLocalInput, setDisplayZone, toLocalInput } from "./time";

describe("Melbourne wall time", () => {
  setDisplayZone("Australia/Melbourne");
  it("round-trips an ordinary time", () => {
    const iso = fromLocalInput("2026-12-25T09:30");
    expect(iso).toBe("2026-12-24T22:30:00.000Z"); // AEDT, UTC+11
    expect(toLocalInput(iso)).toBe("2026-12-25T09:30");
  });
  it("uses standard time in winter", () => {
    expect(fromLocalInput("2026-07-01T09:30")).toBe("2026-06-30T23:30:00.000Z"); // AEST, UTC+10
  });
  it("rejects a time skipped by the October change", () => {
    expect(fromLocalInput("2026-10-04T02:30")).toBeNull();
  });
  it("takes the earlier instant for the repeated April hour", () => {
    expect(fromLocalInput("2026-04-05T02:30")).toBe("2026-04-04T15:30:00.000Z");
  });
  it("rejects malformed input", () => {
    expect(fromLocalInput("25/12/2026 09:30")).toBeNull();
  });
});
