import * as Crypto from 'expo-crypto';
import * as Network from 'expo-network';
import { AppState as RNAppState, type AppStateStatus, type NativeEventSubscription } from 'react-native';

import { ApiClient, ApiError, describeError, NetworkError, normalizeBaseUrl } from '../core/apiClient';
import { HttpSyncTransport } from '../core/httpTransport';
import { newClientEventId, newDeviceId, uuidV4 } from '../core/ids';
import { DEFAULT_MAX_PROOF_BYTES } from '../core/image';
import type { LocationMode } from '../core/locationMode';
import { LocationUplink } from '../core/locationUplink';
import { buildDisplayOrders, nextStop, type DisplayOrder, type ReviewEntry } from '../core/overlay';
import type { QueueItem } from '../core/queue';
import { RealtimeClient, type RealtimeState, type SocketLike } from '../core/realtime';
import { simulateTick, type LatLng } from '../core/simulate';
import { SyncEngine, type EngineEvent } from '../core/syncEngine';
import type { DriverOrder, DriverToday, OrderStatus } from '../core/types';
import { KeyValue, openDb, SqliteQueueStorage } from '../platform/db';
import { currentForegroundPermission, watchDevicePosition } from '../platform/location';
import { deleteProofFile, inspectPickedImage, persistProof } from '../platform/proofFiles';
import { clearSession, loadSession, saveSession, type StoredSession } from '../platform/secure';

export const DEFAULT_BASE_URL = 'http://10.0.2.2:8088';
const SIM_SPEED_MPS = 12; // about 43 km/h: plausible inner-city driving
const SIM_TICK_MS = 5_000;

export interface LocationStatus {
  mode: LocationMode | null;
  running: boolean;
  position: LatLng | null;
  lastFixAt: number | null;
  lastSentAt: number | null;
  buffered: number;
  error: string | null;
}

export interface AppStateSnapshot {
  phase: 'booting' | 'signed_out' | 'ready';
  bootError: string | null;
  session: StoredSession | null;
  lastBaseUrl: string;
  deviceId: string | null;
  today: DriverToday | null;
  todayFetchedAt: number | null;
  todayError: string | null;
  refreshing: boolean;
  items: QueueItem[];
  networkUp: boolean | null;
  lastRequestFailed: boolean;
  syncing: boolean;
  syncNote: string | null;
  authRequired: boolean;
  realtime: RealtimeState;
  realtimeRetryInMs: number | null;
  location: LocationStatus;
  maxProofBytes: number;
}

type Listener = () => void;

const randomBytes = (n: number) => Crypto.getRandomBytes(n);

const initialLocation: LocationStatus = { mode: null, running: false, position: null, lastFixAt: null, lastSentAt: null, buffered: 0, error: null };

/**
 * Owns everything with a lifecycle: the SQLite queue, the sync engine and its timer, the
 * realtime socket, the location uplink and the cached /driver/today snapshot. Screens read a
 * snapshot through useAppState() and call the methods below.
 */
export class DriverController {
  private state: AppStateSnapshot = {
    phase: 'booting',
    bootError: null,
    session: null,
    lastBaseUrl: DEFAULT_BASE_URL,
    deviceId: null,
    today: null,
    todayFetchedAt: null,
    todayError: null,
    refreshing: false,
    items: [],
    networkUp: null,
    lastRequestFailed: false,
    syncing: false,
    syncNote: null,
    authRequired: false,
    realtime: 'idle',
    realtimeRetryInMs: null,
    location: initialLocation,
    maxProofBytes: DEFAULT_MAX_PROOF_BYTES,
  };
  private listeners = new Set<Listener>();
  private kv: KeyValue | null = null;
  private storage: SqliteQueueStorage | null = null;
  private api: ApiClient | null = null;
  private engine: SyncEngine | null = null;
  private realtime: RealtimeClient | null = null;
  private uplink: LocationUplink | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private simTimer: ReturnType<typeof setInterval> | null = null;
  private stopDeviceWatch: (() => void) | null = null;
  private cursor: number | null = null;
  private appStateSub: NativeEventSubscription | null = null;
  private netSub: { remove: () => void } | null = null;
  private appActive = true;
  private locationKey = '';

  // ---- store plumbing ----

  getState = (): AppStateSnapshot => this.state;

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private set(patch: Partial<AppStateSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  displayOrders(): DisplayOrder[] {
    return buildDisplayOrders(this.state.today?.orders ?? [], this.state.items);
  }

  // ---- boot / session ----

  async boot(): Promise<void> {
    try {
      const db = await openDb();
      this.kv = new KeyValue(db);
      this.storage = new SqliteQueueStorage(db);
      let deviceId = await this.kv.get('device_id');
      if (!deviceId) {
        deviceId = newDeviceId(randomBytes);
        await this.kv.set('device_id', deviceId);
      }
      const lastBaseUrl = (await this.kv.get('last_base_url')) ?? DEFAULT_BASE_URL;
      this.set({ deviceId, lastBaseUrl });
      this.watchEnvironment();
      const session = await loadSession();
      if (session) {
        await this.startSession(session);
      } else {
        this.set({ phase: 'signed_out' });
      }
    } catch (e) {
      this.set({ phase: 'signed_out', bootError: describeError(e) });
    }
  }

  private watchEnvironment(): void {
    this.appStateSub?.remove();
    this.appStateSub = RNAppState.addEventListener('change', (s: AppStateStatus) => this.onAppState(s));
    this.netSub?.remove();
    try {
      this.netSub = Network.addNetworkStateListener((ev) => this.onNetwork(ev.isConnected !== false && ev.isInternetReachable !== false));
      Network.getNetworkStateAsync()
        .then((ev) => this.onNetwork(ev.isConnected !== false && ev.isInternetReachable !== false))
        .catch(() => {});
    } catch {
      this.netSub = null;
    }
  }

  private onNetwork(up: boolean): void {
    const was = this.state.networkUp;
    this.set({ networkUp: up });
    if (up && was === false && this.state.phase === 'ready') {
      this.set({ lastRequestFailed: false });
      void this.syncNow();
      this.realtime?.reconnectNow();
      this.refreshSoon(0);
    }
  }

  private onAppState(s: AppStateStatus): void {
    const active = s === 'active';
    if (active === this.appActive) return;
    this.appActive = active;
    if (this.state.phase !== 'ready') return;
    if (active) {
      this.realtime?.reconnectNow();
      this.refreshSoon(0);
      void this.syncNow();
      this.updateLocationLoop();
    } else {
      // Foreground-only location: stop sharing as soon as the app leaves the screen.
      this.stopLocationLoop();
    }
  }

  private async startSession(session: StoredSession): Promise<void> {
    if (!this.kv || !this.storage || !this.state.deviceId) throw new Error('storage not ready');
    this.teardownSession();
    const api = new ApiClient({ baseUrl: session.baseUrl, getToken: () => this.state.session?.token ?? null });
    this.api = api;
    const userId = session.principal.user_id;
    const cached = await this.kv.get(`today:${userId}`);
    let today: DriverToday | null = null;
    let fetchedAt: number | null = null;
    if (cached) {
      try {
        const c = JSON.parse(cached) as { today: DriverToday; fetchedAt: number };
        today = c.today;
        fetchedAt = c.fetchedAt;
      } catch {
        // ignore a corrupt cache
      }
    }
    const cursorRaw = await this.kv.get(`cursor:${session.principal.workspace_id}`);
    this.cursor = cursorRaw ? Number(cursorRaw) : null;
    this.engine = new SyncEngine({
      storage: this.storage,
      transport: new HttpSyncTransport(api, (item) => ({ uri: item.payload.fileUri, name: `${item.id}.${item.payload.mimeType === 'image/png' ? 'png' : 'jpg'}`, type: item.payload.mimeType })),
      ownerId: userId,
      deviceId: this.state.deviceId,
      newId: () => newClientEventId(randomBytes),
      onEvent: (e) => this.onEngineEvent(e),
    });
    this.uplink = new LocationUplink({ send: (events) => api.sendLocations(events), newId: () => uuidV4(randomBytes) });
    this.set({ session, phase: 'ready', today, todayFetchedAt: fetchedAt, todayError: null, authRequired: false, syncNote: null, location: initialLocation });
    await this.reloadItems();
    this.startRealtime(session);
    api
      .meta()
      .then((m) => {
        if (m?.max_proof_bytes > 0) this.set({ maxProofBytes: m.max_proof_bytes });
      })
      .catch(() => {});
    await this.refreshToday();
    void this.syncNow();
  }

  private teardownSession(): void {
    this.realtime?.stop();
    this.realtime = null;
    this.stopLocationLoop();
    this.uplink = null;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.syncTimer = this.refreshTimer = null;
    this.engine = null;
    this.api = null;
  }

  async signIn(baseUrlRaw: string, email: string, password: string): Promise<void> {
    if (!this.kv) throw new Error('App storage is not ready.');
    const baseUrl = normalizeBaseUrl(baseUrlRaw);
    if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) throw new Error('Enter the server address, for example http://10.0.2.2:8088.');
    const api = new ApiClient({ baseUrl, getToken: () => null });
    const res = await api.login(email.trim(), password);
    if (!res.token) throw new Error('The server did not issue a mobile session token.');
    if (res.principal.role !== 'driver' || !res.principal.driver_id) {
      // Do not keep a dispatcher or viewer session on a driver device.
      const tmp = new ApiClient({ baseUrl, getToken: () => res.token ?? null });
      await tmp.logout().catch(() => {});
      throw new Error('This app is for drivers. Sign in with a driver account.');
    }
    await this.kv.set('last_base_url', baseUrl);
    const session: StoredSession = { baseUrl, token: res.token, principal: res.principal, expiresAt: res.expires_at };
    await saveSession(session);
    this.set({ lastBaseUrl: baseUrl });
    await this.startSession(session);
  }

  async signOut(): Promise<void> {
    const api = this.api;
    this.teardownSession();
    if (api) await api.logout().catch(() => {});
    await clearSession();
    this.set({ phase: 'signed_out', session: null, today: null, todayFetchedAt: null, items: [], authRequired: false, realtime: 'stopped', location: initialLocation });
  }

  /** Lists servers' demo accounts (only in demo mode) to fill the sign-in form. */
  async probeServer(baseUrlRaw: string): Promise<{ demo: boolean; drivers: string[] }> {
    const api = new ApiClient({ baseUrl: normalizeBaseUrl(baseUrlRaw), getToken: () => null, timeoutMs: 6_000 });
    const m = await api.meta();
    return { demo: !!m.demo_mode, drivers: (m.demo_accounts ?? []).filter((a) => a.role === 'driver').map((a) => a.email) };
  }

  // ---- today snapshot ----

  private noteRequest(err: unknown | null): void {
    if (err === null) {
      if (this.state.lastRequestFailed) this.set({ lastRequestFailed: false });
      return;
    }
    if (err instanceof NetworkError) this.set({ lastRequestFailed: true });
    if (err instanceof ApiError && err.status === 401) this.set({ authRequired: true });
  }

  /** userInitiated shows the pull-to-refresh spinner; background refreshes stay silent. */
  async refreshToday(userInitiated = false): Promise<void> {
    const api = this.api;
    const session = this.state.session;
    if (!api || !session || !this.kv) return;
    if (userInitiated) this.set({ refreshing: true });
    try {
      const today = await api.today();
      const fetchedAt = Date.now();
      this.noteRequest(null);
      this.set({ today, todayFetchedAt: fetchedAt, todayError: null });
      await this.kv.set(`today:${session.principal.user_id}`, JSON.stringify({ today, fetchedAt }));
      this.updateLocationLoop();
    } catch (e) {
      this.noteRequest(e);
      this.set({ todayError: describeError(e) });
    } finally {
      if (this.state.refreshing) this.set({ refreshing: false });
    }
  }

  private refreshSoon(ms = 400): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshToday();
    }, ms);
  }

  private mergeOrder(order: DriverOrder): void {
    const today = this.state.today;
    if (!today) return;
    const orders = today.orders.map((o) => (o.id === order.id ? { ...order, proof_count: Math.max(o.proof_count, order.proof_count) } : o));
    this.set({ today: { ...today, orders } });
  }

  // ---- queue and sync ----

  private async reloadItems(): Promise<void> {
    if (!this.engine) return;
    this.set({ items: await this.engine.list() });
  }

  private onEngineEvent(e: EngineEvent): void {
    switch (e.type) {
      case 'applied':
      case 'duplicate':
        if (e.order) this.mergeOrder(e.order);
        this.noteRequest(null);
        break;
      case 'conflict':
        if (e.order) this.mergeOrder(e.order);
        this.noteRequest(null);
        break;
      case 'removed':
        if (e.item.kind === 'proof') deleteProofFile(e.item.payload.fileUri);
        break;
      case 'network_error':
        this.set({ lastRequestFailed: true, syncNote: `Offline. Retrying in ${Math.ceil(e.delayMs / 1000)} s.` });
        break;
      case 'auth_required':
        this.set({ authRequired: true, syncNote: 'Session expired. Sign in again to sync.' });
        break;
      case 'forbidden':
        this.set({ syncNote: e.message });
        break;
      default:
        break;
    }
  }

  async syncNow(force = true): Promise<void> {
    const engine = this.engine;
    if (!engine) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.set({ syncing: true });
    try {
      const r = await engine.flush({ force });
      if (r.stoppedBy === null && r.sent > 0) {
        const parts: string[] = [];
        if (r.applied + r.duplicates) parts.push(`${r.applied + r.duplicates} synced`);
        if (r.proofsUploaded) parts.push(`${r.proofsUploaded} photo${r.proofsUploaded === 1 ? '' : 's'} uploaded`);
        if (r.conflicts) parts.push(`${r.conflicts} need review`);
        if (r.rejected) parts.push(`${r.rejected} refused`);
        if (r.retried) parts.push(`${r.retried} waiting to retry`);
        this.set({ syncNote: parts.join(' · ') || null });
      }
      if (r.applied + r.duplicates + r.conflicts + r.proofsUploaded > 0) this.refreshSoon(800);
    } catch (e) {
      this.set({ syncNote: describeError(e) });
    } finally {
      this.set({ syncing: false });
      await this.reloadItems();
      await this.scheduleSync();
    }
  }

  private async scheduleSync(): Promise<void> {
    const engine = this.engine;
    if (!engine) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    const wake = await engine.nextWakeAt();
    if (wake === null) return;
    const delay = Math.max(250, wake - Date.now());
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.syncNow(false);
    }, delay);
  }

  async transition(order: DisplayOrder, to: OrderStatus, reason?: string, note?: string): Promise<void> {
    const engine = this.engine;
    if (!engine) throw new Error('Not signed in.');
    if (!order.actions.includes(to)) throw new Error('That action is no longer available for this stop.');
    await engine.enqueueTransition({ orderId: order.id, orderReference: order.reference, toStatus: to, baseVersion: order.version, reason, note });
    await this.reloadItems();
    this.updateLocationLoop();
    void this.syncNow();
  }

  async attachProof(order: DisplayOrder, pickedUri: string): Promise<void> {
    const engine = this.engine;
    if (!engine) throw new Error('Not signed in.');
    const check = await inspectPickedImage(pickedUri, this.state.maxProofBytes);
    if (!check.ok) throw new Error(check.message);
    const fileUri = await persistProof(pickedUri, `proof_${uuidV4(randomBytes)}`, check.mimeType);
    try {
      await engine.enqueueProof({ orderId: order.id, orderReference: order.reference, fileUri, mimeType: check.mimeType, sizeBytes: check.sizeBytes });
    } catch (e) {
      deleteProofFile(fileUri);
      throw e;
    }
    await this.reloadItems();
    void this.syncNow();
  }

  async resolveReview(entry: ReviewEntry, note: string): Promise<void> {
    const engine = this.engine;
    if (!engine) throw new Error('Not signed in.');
    try {
      if (entry.kind === 'local_conflict') await engine.acknowledge(entry.item.id, note);
      else if (entry.kind === 'server_conflict') await engine.acknowledgeServerConflict(entry.conflict.id, note);
      else await engine.dismissRejected(entry.item.id);
      this.noteRequest(null);
    } catch (e) {
      this.noteRequest(e);
      throw e;
    } finally {
      await this.reloadItems();
    }
    this.refreshSoon(0);
  }

  // ---- shift ----

  async startShift(mode: LocationMode): Promise<void> {
    const api = this.api;
    if (!api) throw new Error('Not signed in.');
    try {
      await api.startShift(mode, true);
      this.noteRequest(null);
    } catch (e) {
      this.noteRequest(e);
      throw e;
    }
    await this.refreshToday();
    void this.syncNow();
  }

  async endShift(): Promise<void> {
    const api = this.api;
    if (!api) throw new Error('Not signed in.');
    this.stopLocationLoop();
    try {
      await api.endShift();
      this.noteRequest(null);
    } catch (e) {
      this.noteRequest(e);
      throw e;
    } finally {
      await this.refreshToday();
    }
  }

  // ---- realtime ----

  private startRealtime(session: StoredSession): void {
    if (!this.api) return;
    const WS = WebSocket as unknown as new (url: string, protocols: string[] | null, options: { headers: Record<string, string> }) => SocketLike;
    const cursorKey = `cursor:${session.principal.workspace_id}`;
    this.realtime = new RealtimeClient({
      url: this.api.realtimeUrl(),
      token: session.token,
      // React Native's WebSocket accepts headers, so the bearer token never goes in the URL.
      socketFactory: (url, token) => new WS(url, null, { headers: { Authorization: `Bearer ${token}` } }),
      loadCursor: () => this.cursor,
      saveCursor: (seq) => {
        this.cursor = seq;
        void this.kv?.set(cursorKey, String(seq));
      },
      onWelcome: () => {
        // fresh, replayed or resync_required: refetch the snapshot so nothing missed while the
        // socket was down stays hidden. resync_required in particular means events were dropped.
        this.refreshSoon(0);
      },
      onEvent: (ev) => {
        if (ev.type === 'pong') return;
        // Driver-addressed events: order.updated, conflict.*, shift.updated, route.updated,
        // driver.updated. The payloads are dashboard-shaped, so refetch the driver view instead.
        this.refreshSoon();
      },
      onState: (s, info) => this.set({ realtime: s, realtimeRetryInMs: info.retryInMs }),
    });
    this.realtime.start();
  }

  // ---- location ----

  private activeShiftMode(): LocationMode | null {
    const sh = this.state.today?.shift;
    if (!sh || sh.status !== 'active' || !sh.location_consent_at) return null;
    return sh.location_mode === 'device' ? 'device' : 'simulated';
  }

  private updateLocationLoop(): void {
    const mode = this.appActive ? this.activeShiftMode() : null;
    const key = `${mode ?? 'off'}:${this.state.today?.shift?.id ?? ''}`;
    if (key === this.locationKey) return;
    this.stopLocationLoop();
    this.locationKey = key;
    if (!mode || !this.uplink) return;
    if (mode === 'simulated') this.startSimulated();
    else void this.startDevice();
  }

  private stopLocationLoop(): void {
    this.locationKey = '';
    if (this.simTimer) clearInterval(this.simTimer);
    this.simTimer = null;
    this.stopDeviceWatch?.();
    this.stopDeviceWatch = null;
    if (this.state.location.running) this.set({ location: { ...this.state.location, running: false } });
  }

  private publishFix(lat: number, lng: number, accuracyM: number | null, recordedAt: number, mode: LocationMode): void {
    const uplink = this.uplink;
    if (!uplink) return;
    const offered = uplink.offer({ lat, lng, accuracyM, recordedAt });
    this.set({ location: { ...this.state.location, mode, running: true, position: { lat, lng }, lastFixAt: recordedAt } });
    if (!offered) return;
    void uplink.flush().then((st) => {
      this.set({ location: { ...this.state.location, lastSentAt: st.lastSentAt, buffered: st.buffered, error: st.lastError } });
    });
  }

  private startSimulated(): void {
    const sh = this.state.today?.shift;
    const start: LatLng = this.state.location.mode === 'simulated' && this.state.location.position
      ? this.state.location.position
      : { lat: sh?.start_lat ?? -37.8136, lng: sh?.start_lng ?? 144.9631 };
    let sim = { position: start, target: null as LatLng | null, arrived: false };
    this.set({ location: { ...initialLocation, mode: 'simulated', running: true, position: start } });
    const tick = () => {
      const stop = nextStop(this.displayOrders(), this.state.today?.route ?? null);
      // Drive only toward a stop the driver has started driving to; otherwise hold position.
      const target = stop && stop.displayStatus === 'en_route' ? { lat: stop.dropoff.lat, lng: stop.dropoff.lng } : null;
      sim = simulateTick(sim, target, SIM_TICK_MS, SIM_SPEED_MPS);
      this.publishFix(sim.position.lat, sim.position.lng, null, Date.now(), 'simulated');
    };
    tick();
    this.simTimer = setInterval(tick, SIM_TICK_MS);
  }

  private async startDevice(): Promise<void> {
    const perm = await currentForegroundPermission();
    if (!perm || !perm.granted) {
      this.set({
        location: { ...initialLocation, mode: 'device', running: false, error: 'Location permission is off, so no device positions are sent. Allow "While using the app" in system settings to share them.' },
      });
      return;
    }
    this.set({ location: { ...initialLocation, mode: 'device', running: true } });
    try {
      const stop = await watchDevicePosition(
        (f) => this.publishFix(f.lat, f.lng, f.accuracyM, f.recordedAt, 'device'),
        (msg) => this.set({ location: { ...this.state.location, error: `Device location unavailable: ${msg}` } }),
      );
      if (this.locationKey.startsWith('device')) this.stopDeviceWatch = stop;
      else stop();
    } catch (e) {
      this.set({ location: { ...this.state.location, running: false, error: describeError(e) } });
    }
  }
}

export const controller = new DriverController();
