import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MapPin } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { fromLocalInput, toLocalInput, zoneAbbrev } from "../lib/time";
import type { Order, Priority, Settings } from "../lib/types";
import { Dialog, Field, Spinner } from "./ui";
import { MapView } from "./MapView";
import { useToast } from "../app/toast";

// Matches domain.MelbourneMetro on the server; the server is still the authority.
const AREA = { minLat: -38.55, maxLat: -37.4, minLng: 144.4, maxLng: 145.65 };

interface FormState {
  reference: string;
  priority: Priority;
  label: string;
  lat: string;
  lng: string;
  start: string;
  end: string;
  service: string;
  notes: string;
  recipient: string;
}

function initial(o?: Order): FormState {
  if (o) {
    return {
      reference: o.reference,
      priority: o.priority,
      label: o.dropoff.label,
      lat: String(o.dropoff.lat),
      lng: String(o.dropoff.lng),
      start: toLocalInput(o.window.start),
      end: toLocalInput(o.window.end),
      service: String(o.service_minutes),
      notes: o.notes,
      recipient: o.recipient_placeholder,
    };
  }
  const start = new Date(Date.now() + 30 * 60_000);
  start.setMinutes(Math.ceil(start.getMinutes() / 15) * 15, 0, 0);
  const end = new Date(start.getTime() + 2 * 3600_000);
  return {
    reference: "",
    priority: "standard",
    label: "",
    lat: "",
    lng: "",
    start: toLocalInput(start),
    end: toLocalInput(end),
    service: "5",
    notes: "",
    recipient: "",
  };
}

/** Client-side checks give fast feedback; the API re-validates everything. */
function validate(f: FormState, editingStop: boolean): Record<string, string> {
  const e: Record<string, string> = {};
  if (f.reference && !/^[A-Za-z0-9-]{3,24}$/.test(f.reference.trim())) e.reference = "3–24 letters, digits or hyphens.";
  if (editingStop) {
    if (f.label.trim().length < 3) e["dropoff.label"] = "Give the stop a label of at least 3 characters.";
    const lat = Number(f.lat);
    const lng = Number(f.lng);
    if (f.lat.trim() === "" || f.lng.trim() === "" || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      e["dropoff.coordinates"] = "Enter latitude and longitude, or click the map.";
    } else if (lat < AREA.minLat || lat > AREA.maxLat || lng < AREA.minLng || lng > AREA.maxLng) {
      e["dropoff.coordinates"] =
        lat > 100 || lng < 100
          ? "These look swapped: Melbourne latitude is about −37.8 and longitude about 145.0."
          : "Outside the Greater Melbourne service area.";
    }
  }
  const s = fromLocalInput(f.start);
  const en = fromLocalInput(f.end);
  if (!s || !en)
    e.window = "Enter a valid start and end. Times that do not exist (daylight saving change) are rejected.";
  else if (+new Date(en) <= +new Date(s)) e.window = "End must be after start.";
  const svc = Number(f.service);
  if (!Number.isInteger(svc) || svc < 1 || svc > 120) e.service_minutes = "1–120 minutes.";
  return e;
}

export function OrderFormDialog({
  order,
  settings,
  onClose,
  onSaved,
}: {
  order?: Order;
  settings: Settings;
  onClose: () => void;
  onSaved?: (o: Order) => void;
}) {
  const editing = !!order;
  const stopEditable = !order || order.status === "pending";
  const [f, setF] = useState<FormState>(() => initial(order));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const qc = useQueryClient();
  const toast = useToast();
  const set = (k: keyof FormState) => (v: string) => setF((x) => ({ ...x, [k]: v }));

  const m = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {
        priority: f.priority,
        window: { start: fromLocalInput(f.start), end: fromLocalInput(f.end) },
        service_minutes: Number(f.service),
        notes: f.notes,
        recipient_placeholder: f.recipient,
      };
      if (stopEditable) body.dropoff = { label: f.label.trim(), lat: Number(f.lat), lng: Number(f.lng) };
      if (editing) {
        body.expected_version = order.version;
        return api.patch<Order>(`/api/v1/orders/${order.id}`, body);
      }
      if (f.reference.trim()) body.reference = f.reference.trim();
      return api.post<Order>("/api/v1/orders", body);
    },
    onSuccess: (o) => {
      void qc.invalidateQueries({ queryKey: ["board"] });
      void qc.invalidateQueries({ queryKey: ["orders"] });
      void qc.invalidateQueries({ queryKey: ["order", o.id] });
      toast.ok(editing ? `${o.reference} updated` : `${o.reference} created`);
      onSaved?.(o);
      onClose();
    },
    onError: (e) => {
      const err = e as ApiError;
      if (err.code === "version_conflict") {
        setFormError(
          "Someone else changed this delivery while you were editing. Close and reopen to see the latest version.",
        );
        return;
      }
      setErrors(err.fields);
      setFormError(err.message);
    },
  });

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    const e = validate(f, stopEditable);
    setErrors(e);
    setFormError(Object.keys(e).length ? "Check the highlighted fields." : null);
    if (Object.keys(e).length === 0) m.mutate();
  };

  const lat = Number(f.lat);
  const lng = Number(f.lng);
  const pick = f.lat && f.lng && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;

  return (
    <Dialog
      open
      wide
      title={editing ? `Edit ${order.reference}` : "New delivery"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="order-form" className="btn btn-primary" disabled={m.isPending}>
            {m.isPending && <Spinner />} {editing ? "Save changes" : "Create delivery"}
          </button>
        </>
      }
    >
      <form id="order-form" onSubmit={submit} noValidate className="stack">
        {formError && (
          <div className="banner banner-bad" role="alert">
            {formError}
          </div>
        )}
        <div className="form-grid">
          <Field
            label="Reference"
            hint={
              editing
                ? "References cannot change."
                : `Optional. Leave blank for the next ${settings.reference_prefix}- number.`
            }
            error={errors.reference}
          >
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input mono"
                value={f.reference}
                disabled={editing}
                onChange={(e) => set("reference")(e.target.value)}
                maxLength={24}
                aria-invalid={!!errors.reference}
              />
            )}
          </Field>
          <Field label="Priority" error={errors.priority}>
            {(id) => (
              <select id={id} className="select" value={f.priority} onChange={(e) => set("priority")(e.target.value)}>
                <option value="standard">Standard</option>
                <option value="priority">Priority</option>
                <option value="urgent">Urgent</option>
              </select>
            )}
          </Field>
          <Field
            className="span-2"
            label="Drop-off label"
            hint={
              stopEditable
                ? "A fictional place name. Do not enter real customer addresses."
                : "The stop can only change while the delivery is unassigned."
            }
            error={errors["dropoff.label"]}
          >
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input"
                value={f.label}
                disabled={!stopEditable}
                onChange={(e) => set("label")(e.target.value)}
                maxLength={120}
                aria-invalid={!!errors["dropoff.label"]}
                placeholder="Fitzroy North, synthetic stop FN-07"
              />
            )}
          </Field>
          <Field label="Latitude" error={errors["dropoff.coordinates"]}>
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input tabular"
                inputMode="decimal"
                value={f.lat}
                disabled={!stopEditable}
                onChange={(e) => set("lat")(e.target.value)}
                aria-invalid={!!errors["dropoff.coordinates"]}
                placeholder="-37.7810"
              />
            )}
          </Field>
          <Field label="Longitude">
            {(id) => (
              <input
                id={id}
                className="input tabular"
                inputMode="decimal"
                value={f.lng}
                disabled={!stopEditable}
                onChange={(e) => set("lng")(e.target.value)}
                aria-invalid={!!errors["dropoff.coordinates"]}
                placeholder="144.9800"
              />
            )}
          </Field>
          {stopEditable && (
            <div className="span-2">
              <div className="hint" style={{ marginBottom: 6 }}>
                <MapPin size={12} aria-hidden style={{ verticalAlign: -1 }} /> Click the map to set the coordinates.
              </div>
              <div className="detail-map" style={{ height: 200 }}>
                <MapView
                  basemap={settings.basemap}
                  pick={pick}
                  onPick={(p) => setF((x) => ({ ...x, lat: String(p.lat), lng: String(p.lng) }))}
                  fitKey={pick ? "pick" : undefined}
                  label="Map for choosing the drop-off point. Coordinates can also be typed."
                />
              </div>
            </div>
          )}
          <Field label={`Window start (${zoneAbbrev()})`} error={errors.window}>
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                type="datetime-local"
                className="input tabular"
                value={f.start}
                onChange={(e) => set("start")(e.target.value)}
                aria-invalid={!!errors.window}
              />
            )}
          </Field>
          <Field label={`Window end (${zoneAbbrev()})`} hint="15 minutes to 12 hours, starting within 14 days.">
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                type="datetime-local"
                className="input tabular"
                value={f.end}
                onChange={(e) => set("end")(e.target.value)}
                aria-invalid={!!errors.window}
              />
            )}
          </Field>
          <Field label="Service time (minutes)" error={errors.service_minutes}>
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input tabular"
                inputMode="numeric"
                value={f.service}
                onChange={(e) => set("service")(e.target.value)}
                aria-invalid={!!errors.service_minutes}
              />
            )}
          </Field>
          <Field
            label="Recipient placeholder"
            hint="A role, not a person: “Front desk”."
            error={errors.recipient_placeholder}
          >
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input"
                value={f.recipient}
                maxLength={80}
                onChange={(e) => set("recipient")(e.target.value)}
              />
            )}
          </Field>
          <Field className="span-2" label="Notes for the driver" error={errors.notes}>
            {(id) => (
              <textarea
                id={id}
                className="textarea"
                value={f.notes}
                maxLength={1000}
                onChange={(e) => set("notes")(e.target.value)}
              />
            )}
          </Field>
        </div>
      </form>
    </Dialog>
  );
}
