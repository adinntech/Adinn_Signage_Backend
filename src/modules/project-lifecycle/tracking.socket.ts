import type { Server, Socket } from 'socket.io';
import { Types } from 'mongoose';
import { assertProjectAccess } from '../../common/project-access';
import { verifyAccess } from '../auth/auth.service';
import { Project } from '../projects/project.model';
import { User } from '../users/user.model';
import { ackBody, ackCapture, resendOpen } from './capture.service';
import { ProjectWorkSession } from './lifecycle.model';
import { verifyGrant } from './tracking.grant';
import { EVENTS, deviceRoom, grantRoom, projectRoom, setTrackingNamespace } from './tracking.bus';

/** Office roles that may watch a project's tracking (the same roles as the Recce Tracking read APIs; SUPER_ADMIN always passes). */
const VIEWERS = ['OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING', 'SUPER_ADMIN'];
const OID = /^[a-f\d]{24}$/i;

type Reply = (r: Record<string, unknown>) => void;
const safe = (cb: unknown): Reply => (typeof cb === 'function' ? (cb as Reply) : () => undefined);

/**
 * `/tracking` namespace (the Adinn Connect namespace `/` and its JWT rules are untouched).
 *
 * Two kinds of connection, decided by the handshake token:
 * - PHONE: `auth.token` = the tracking permission (`trk_...`, the same grant as the background upload). Checked on connect AND on every
 *   event (a withdrawn grant answers GRANT_REVOKED and its sockets are closed by `dropGrantSockets`). Needs an active session of that person.
 *   Joins only its own rooms; it can acknowledge only its own requests; it never receives GPS of anyone.
 * - OFFICE: `auth.token` = the normal access JWT of an office role. Joins a project room only after the same project-scope check as REST.
 *
 * REST stays the source of truth: GPS is published only after the database write, and screens reload from REST after a reconnect.
 * Nothing here logs tokens or coordinates.
 */
export function initTrackingSocket(io: Server) {
  const nsp = io.of('/tracking');
  setTrackingNamespace(nsp);

  nsp.use(async (socket, next) => {
    try {
      const token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
      if (token.startsWith('trk_')) {
        const g = await verifyGrant(token);
        const active = await ProjectWorkSession.exists({ assignee: new Types.ObjectId(g.userId), endedAt: null });
        if (!active) return next(new Error('NO_ACTIVE_SESSION'));
        Object.assign(socket.data, { kind: 'PHONE', token, userId: g.userId, role: g.role, deviceId: g.deviceId, grantId: g.grantId });
        return next();
      }
      const a = verifyAccess(token) as { sub: string; role: string; exp?: number };
      if (!VIEWERS.includes(a.role)) return next(new Error('FORBIDDEN'));
      const u = await User.exists({ _id: a.sub, isActive: true, deletedAt: null });
      if (!u) return next(new Error('UNAUTHORIZED'));
      Object.assign(socket.data, { kind: 'OFFICE', userId: a.sub, role: a.role, exp: a.exp ?? 0 });
      return next();
    } catch (e) {
      const code = (e as { code?: string }).code;
      next(new Error(code === 'GRANT_REVOKED' || code === 'GRANT_EXPIRED' || code === 'ACCOUNT_INACTIVE' ? code : 'UNAUTHORIZED'));
    }
  });

  nsp.on('connection', (socket: Socket) => {
    if (socket.data.kind === 'PHONE') return onPhone(socket);
    return onOffice(socket);
  });
}

/** Re-checks the phone's permission on every event: revocation / expiry / inactive account stop it at once. */
async function phoneStillValid(socket: Socket) {
  try {
    const g = await verifyGrant(socket.data.token as string);
    return g.userId === socket.data.userId && g.deviceId === socket.data.deviceId;
  } catch {
    return false;
  }
}

function onPhone(socket: Socket) {
  const { userId, deviceId, grantId } = socket.data as { userId: string; deviceId: string; grantId: string };
  void socket.join([deviceRoom(userId), deviceRoom(userId, deviceId), grantRoom(grantId)]);
  // Requests made while the phone was away: sent again; only its ack proves receipt.
  void resendOpen(userId, deviceId).then((list) => { for (const r of list) socket.emit(EVENTS.captureRequest, r); }).catch(() => undefined);

  socket.on('capture:ack', async (msg: unknown, cb?: unknown) => {
    const reply = safe(cb);
    if (!(await phoneStillValid(socket))) { reply({ ok: false, code: 'GRANT_REVOKED' }); socket.disconnect(true); return; }
    const m = (msg ?? {}) as { requestId?: unknown; state?: unknown; reason?: unknown };
    if (typeof m.requestId !== 'string' || !OID.test(m.requestId)) return reply({ ok: false, code: 'VALIDATION_ERROR' });
    const body = ackBody.safeParse({ state: m.state, ...(m.reason !== undefined ? { reason: m.reason } : {}) });
    if (!body.success) return reply({ ok: false, code: 'VALIDATION_ERROR' });
    try {
      const r = await ackCapture({ id: userId, role: socket.data.role }, m.requestId, body.data, deviceId, 'SOCKET');
      reply({ ok: true, ...r });
    } catch (e) {
      reply({ ok: false, code: (e as { code?: string }).code ?? 'ERROR' });
    }
  });

  socket.on('capture:pending', async (cb?: unknown) => {
    const reply = safe(cb);
    if (!(await phoneStillValid(socket))) { reply({ ok: false, code: 'GRANT_REVOKED' }); socket.disconnect(true); return; }
    reply({ ok: true, requests: await resendOpen(userId, deviceId).catch(() => []) });
  });
}

function onOffice(socket: Socket) {
  const expired = () => !!socket.data.exp && Date.now() >= (socket.data.exp as number) * 1000;
  socket.on('tracking:join', async (projectId: unknown, cb?: unknown) => {
    const reply = safe(cb);
    // An expired access token keeps no socket: the screen reconnects with a fresh one (and then recovers missed points through REST).
    if (expired()) { reply({ ok: false, code: 'TOKEN_EXPIRED' }); socket.disconnect(true); return; }
    if (typeof projectId !== 'string' || !OID.test(projectId)) return reply({ ok: false, code: 'VALIDATION_ERROR' });
    try {
      await assertProjectAccess({ id: socket.data.userId as string, role: socket.data.role }, projectId);
      if (!(await Project.exists({ _id: projectId, deletedAt: null }))) throw new Error('NOT_FOUND');
      await socket.join(projectRoom(projectId));
      reply({ ok: true });
    } catch {
      reply({ ok: false, code: 'NOT_FOUND' }); // same answer for "no access" and "no project": nothing is revealed
    }
  });
  socket.on('tracking:leave', (projectId: unknown) => {
    if (typeof projectId === 'string') void socket.leave(projectRoom(projectId));
  });
}
