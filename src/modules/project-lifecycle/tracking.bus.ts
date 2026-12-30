import type { Namespace } from 'socket.io';
import { env } from '../../config/env';

/**
 * Outgoing side of the `/tracking` Socket.IO namespace, kept apart from the socket handlers so services can emit without importing them.
 * Without a namespace (tests, a server started without sockets) every emit is a no-op: REST stays the source of truth.
 * Connections live in this process; several API instances would need the Socket.IO Redis adapter (not used today).
 */
let nsp: Namespace | null = null;
export const setTrackingNamespace = (n: Namespace | null) => {
  nsp = n;
};

/** Every phone of a person / one phone of a person / one tracking permission (used to drop sockets of a withdrawn grant). */
export const deviceRoom = (userId: string, deviceId?: string | null) => (deviceId ? `dev:${userId}:${deviceId}` : `dev:${userId}`);
export const grantRoom = (grantId: string) => `grant:${grantId}`;
/** Office viewers of one project (joined only after the server checked their access). */
export const projectRoom = (projectId: string) => `proj:${projectId}`;

export const EVENTS = {
  /** server -> phone: a Current Location request ({ v, id, sessionId, requestedAt, expiresAt }). Receipt is proven only by the phone's ack. */
  captureRequest: 'capture:request',
  /** server -> office: a request changed state ({ v, projectId, sessionId, request }). */
  captureStatus: 'tracking:capture-status',
  /** server -> office: a GPS reading was STORED (never sent before the database write). */
  gpsPersisted: 'tracking:gps-persisted',
  /** server -> office: a road-route request / outstanding segment changed state (PENDING / COMPLETED / FAILED), after the database write. */
  routeState: 'tracking:route-state',
  /** server -> office: a route JOB changed (ids + job status + seq only); the screen re-reads `/road-route/state` for the counts. */
  routeJob: 'tracking:route-job',
  /** server -> office: the automatic Roads match state of one session changed (ids + state + time only); the screen re-reads `/verification`. */
  routeMatch: 'tracking:route-match',
  /** server -> office: a work session was closed by the server (ids, end kind and times only; never a location). */
  sessionEnded: 'tracking:session-ended',
} as const;

/**
 * A session the SERVER closed (today: the automatic daily End). Sent after the database write, to the project room only (joined after the
 * REST project-scope check), so only office users who may see this project get it. The screen re-reads REST; the payload has no location,
 * device id or account data.
 */
export function emitSessionEnded(p: { projectId: string; sessionId: string; personId: string; endKind: string; endedAt: Date; processedAt: Date; endLocationStatus?: string }) {
  // `endLocationStatus` (additive) is only a status word: the coordinate is read over REST (project scope), never sent on the socket.
  emitToProject(p.projectId, EVENTS.sessionEnded, { v: 1, projectId: p.projectId, sessionId: p.sessionId, person: { id: p.personId }, endKind: p.endKind, endedAt: p.endedAt, processedAt: p.processedAt, ...(p.endLocationStatus ? { endLocationStatus: p.endLocationStatus } : {}) });
}

export function emitToDevice(userId: string, deviceId: string | null, event: string, payload: unknown) {
  nsp?.to(deviceRoom(userId, deviceId)).emit(event, payload);
}
export function emitToProject(projectId: string, event: string, payload: unknown) {
  nsp?.to(projectRoom(projectId)).emit(event, payload);
}
/** A withdrawn permission (sign out, re-issue, inactive account) closes its sockets at once. */
export function dropGrantSockets(grantIds: string[]) {
  for (const g of grantIds) nsp?.in(grantRoom(g)).disconnectSockets(true);
}

/**
 * Display class of a reading's reported accuracy (approved thresholds): <= GPS_QUALITY_ACCEPTABLE_M (50 m) VALID, <= ROUTE_MAX_ACCURACY_M
 * (200 m) LOW_ACCURACY, above it UNTRUSTED_FOR_ROUTE. A label for the map only; storage and route rules are unchanged.
 */
export function accuracyClassOf(accuracy: number): 'VALID' | 'LOW_ACCURACY' | 'UNTRUSTED_FOR_ROUTE' {
  return accuracy <= env.GPS_QUALITY_ACCEPTABLE_M ? 'VALID' : accuracy <= env.ROUTE_MAX_ACCURACY_M ? 'LOW_ACCURACY' : 'UNTRUSTED_FOR_ROUTE';
}

export type PersistedFix = { eventId: string; projectId: string; sessionIds: string[]; userId: string; source: string; capturedAt: Date; lat: number; lng: number; accuracy: number; quality: string | null; late: boolean; receivedAt?: Date; motionState?: string | null };
/**
 * Versioned payload: only what the map needs (no device id, token or account data). `receivedAt`, `motionState` and `accuracyClass` are
 * additive (v stays 1; older listeners ignore them). Callers emit only after the database write and only with sessions the reading
 * really belongs to (device binding is applied before this is called).
 */
export function emitPersisted(f: PersistedFix) {
  emitToProject(f.projectId, EVENTS.gpsPersisted, {
    v: 1, eventId: f.eventId, projectId: f.projectId, sessionIds: f.sessionIds, person: { id: f.userId }, source: f.source,
    capturedAt: f.capturedAt, lat: f.lat, lng: f.lng, accuracy: f.accuracy, quality: f.quality, sync: f.late ? 'DELAYED' : 'ON_TIME',
    receivedAt: f.receivedAt ?? null, motionState: f.motionState ?? null, accuracyClass: accuracyClassOf(f.accuracy),
  });
}

export type RouteStatePayload = {
  requestId: string; projectId: string; sessionId: string; personId: string; trigger: string; scope: string; status: string;
  fromAt: Date | null; toAt: Date | null; inputPoints: number; retryCount: number; roadSegments: number; pendingSegments: number; failedSegments: number;
  failureReason: string | null; resolvedBy: string | null; at: Date;
  /** Additive (Phase 2.1): a batch of late (offline) readings inside an already batched range. */
  late?: boolean;
  /** Additive (Phase 3c): processing state of a batch (PENDING | PROCESSING | READY | RETRY_PENDING | FAILED | FINALIZED); null for VIEW. */
  jobStatus?: string | null;
};
/**
 * Route state of one session (versioned). Ids, times, counts and a failure code only: no coordinates, no road geometry, no device id, no
 * key. Sent to the project room only (joined after the REST project-scope check), so another project's screen never receives it; the
 * screen keeps it only for a session it shows. `requestId` + `status` identify the event (dedupe); `at` orders events of one request.
 */
export function emitRouteState(p: RouteStatePayload) {
  emitToProject(p.projectId, EVENTS.routeState, { v: 1, ...p });
}

export type RouteJobPayload = { projectId: string; sessionId: string; requestId: string; jobStatus: string; seq: number; at: Date };
/**
 * Minimal route-job event (Phase 3d): no coordinates, geometry, device id, person data, counts or failure text. `requestId` + `seq`
 * order the events of one job (a screen ignores a seq it has already seen or passed). The authoritative counts come from REST.
 * Sent whenever route jobs are on, independently of the paid road service.
 */
export function emitRouteJob(p: RouteJobPayload) {
  emitToProject(p.projectId, EVENTS.routeJob, { v: 1, ...p });
}

/** Automatic Roads match state (no coordinates, geometry, person, device, counts or error text). REST `/verification` stays the authority. */
export function emitRouteMatch(p: { projectId: string; sessionId: string; state: string; at: Date }) {
  emitToProject(p.projectId, EVENTS.routeMatch, { v: 1, projectId: p.projectId, sessionId: p.sessionId, state: p.state, at: p.at });
}
