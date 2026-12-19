import type { Namespace } from 'socket.io';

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
} as const;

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

export type PersistedFix = { eventId: string; projectId: string; sessionIds: string[]; userId: string; source: string; capturedAt: Date; lat: number; lng: number; accuracy: number; quality: string | null; late: boolean };
/** Versioned payload: only what the map needs (no device id, token or account data). */
export function emitPersisted(f: PersistedFix) {
  emitToProject(f.projectId, EVENTS.gpsPersisted, {
    v: 1, eventId: f.eventId, projectId: f.projectId, sessionIds: f.sessionIds, person: { id: f.userId }, source: f.source,
    capturedAt: f.capturedAt, lat: f.lat, lng: f.lng, accuracy: f.accuracy, quality: f.quality, sync: f.late ? 'DELAYED' : 'ON_TIME',
  });
}
