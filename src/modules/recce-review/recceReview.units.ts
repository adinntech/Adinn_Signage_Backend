import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { Project } from '../projects/project.model';
import { Site } from '../sites/site.model';
import { User } from '../users/user.model';
import { notify } from '../notifications/notification.service';
import { postShopMessage } from '../connect/connect.service';
import {
  assertCanSeeProject, assertProjectOpen, clientNameFor, EDITABLE_UNIT, siteLabel, flatItems, getConfig, hasUsableGps, isLivePhoto, link, logEvent, mediaTypeOf, mergeFieldItems, nameMap, presentPhoto, REVIEWABLE, roleMap, stageOf, unitIdOf, type MediaItem,
} from './recceReview.common';
import { CATEGORY_LABEL, MEASURE_FIELDS, RecceSubmission, REVIEW_STAGES, STAGE_LABEL, type ReviewStage } from './recceReview.model';
import { afterDecision, notifyFinalApproval, workspace } from './recceReview.review';

/**
 * Unit-wise review on the shop's own record: mediaItems[] → units[] → photos / versions / reviews / reworks.
 * The field app (unchanged) sends flat lines and flat photos; its draft is merged into the units (common.mergeFieldItems) and
 * `syncAfterSubmit` turns every submit into unit versions (a new version only for units that are new or were sent back).
 * Reviewers decide each unit for their own stage (`decideUnits`). The shop status, pending stage, shop-level reviews and the
 * field app's rework list are rolled up from the units. Every write is one compare-and-set on the shop's `rev`, retried when
 * another write landed first.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = any;

const OPEN = ['SUBMITTED', 'UNDER_REVIEW'];
/** Statuses in which the derived correction scope applies: the open review round, and the round that ended with boards sent back. */
const SCOPE_STATUSES = [...OPEN, 'REWORK_REQUIRED'];
const unitLabel = (m: Row, u: Row) => `${m.name ?? m.mediaType ?? m.mediaKey} · ${u.unitId}`;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x ?? null));
const unitsOf = (items: Row[]) => (items ?? []).flatMap((m: Row) => (m.units ?? []).map((u: Row) => ({ m, u })));
/** The latest entry of a stage on a version (a revert is a later entry after the approval). */
const reviewOf = (u: Row, stage: string, version = u.currentVersion) => [...(u.reviews ?? [])].reverse().find((r: Row) => r.version === version && r.stage === stage);
const SENT_BACK = ['REJECTED', 'REVERTED'];
const currentReviews = (u: Row) => (u.reviews ?? []).filter((r: Row) => r.version === u.currentVersion);
const reworkIdOf = (u: Row, version: number, stage: string) => `rw_${String(u.unitId).toLowerCase()}_v${version}_${stage.toLowerCase()}`;

/** True when the shop is reviewed unit by unit (it has a submitted unit, or older unit data still to be moved). */
export const hasUnits = (sub: Row) => !!sub?.boards?.length || unitsOf(sub?.mediaItems ?? []).some(({ u }) => u.currentVersion > 0);

/* ------------------------------------------------ flat submit (field app) → unit versions ------------------------------------------------ */

/** The unit a flat photo belongs to: its unitKey when the app sent one, otherwise Unit 1 of its media line (or of the first line). */
function targetOf(p: Row, items: Row[]): { m: Row; u: Row } | null {
  if (p.unitKey) for (const m of items) for (const u of m.units ?? []) if (u.fieldKey === p.unitKey || `${m.mediaKey}-${u.unitId}` === p.unitKey) return { m, u };
  const m = items.find((x) => x.mediaKey === p.mediaKey) ?? items[0];
  return m?.units?.[0] ? { m, u: m.units[0] } : null;
}

function changedFieldsOf(prev: Row, next: Row, photosById: Map<string, Row>) {
  if (!prev) return [];
  const out: string[] = [];
  for (const k of ['width', 'height']) if ((prev.measurement?.[k] ?? null) !== (next.measurement?.[k] ?? null)) out.push(`measurement.${k}`);
  if ((prev.installationType ?? null) !== (next.installationType ?? null)) out.push('installationType');
  const ans = (l: Row[]) => new Map((l ?? []).map((a: Row) => [a.questionId, a.answer ?? '']));
  const a = ans(prev.answers);
  const b = ans(next.answers);
  for (const q of new Set([...a.keys(), ...b.keys()])) if ((a.get(q) ?? '') !== (b.get(q) ?? '')) out.push(`answers.${q}`);
  const before = new Set((prev.photoIds ?? []).map(String));
  for (const id of next.photoIds ?? []) if (!before.has(String(id))) { const c = photosById.get(String(id))?.category; if (c && !out.includes(`photos.${c}`)) out.push(`photos.${c}`); }
  return out;
}

/**
 * Applies one flat shop version to the media items. Line fields and editable units come from the version's snapshot; every unit's
 * photos are refreshed (old ones kept); units that are new or were sent back get a new version with pending reviews, and their open
 * rework is marked as resubmitted. Approved and waiting units stay as they are.
 */
function applyFlatVersion(items: Row[], flat: Row, allPhotos: Row[], stages: ReviewStage[]) {
  const merged = mergeFieldItems(items, (flat.mediaItems ?? []) as MediaItem[]);
  const inVersion = new Set((flat.photos ?? []).map(String));
  const nonDraft = allPhotos.filter((p) => p.state !== 'DRAFT');
  const byId = new Map(nonDraft.map((p) => [String(p._id), p]));
  const touched: { m: Row; u: Row }[] = [];
  for (const m of merged) {
    for (const u of m.units) {
      const mine = (p: Row) => targetOf(p, merged)?.u === u;
      u.photos = nonDraft.filter(mine).map((p) => clone(p));
      if (u.currentVersion > 0 && !EDITABLE_UNIT.includes(u.status)) continue;
      const prev = (u.versions ?? []).at(-1);
      const version = (u.currentVersion ?? 0) + 1;
      const next = {
        version, shopVersion: flat.version, submittedBy: flat.submittedBy, submittedAt: flat.submittedAt, installationType: u.installationType ?? null,
        measurement: u.measurement, answers: u.answers ?? [], photoIds: nonDraft.filter((p) => inVersion.has(String(p._id)) && mine(p)).map((p) => p._id),
      };
      for (const rw of u.reworks ?? []) if (rw.status === 'OPEN') Object.assign(rw, { status: 'RESUBMITTED', resolvedInVersion: version, resolvedAt: flat.submittedAt });
      (u.versions ??= []).push({ ...next, changedFields: changedFieldsOf(prev, next, byId) });
      (u.reviews ??= []).push(...stages.map((stage) => ({ version, stage, decision: 'PENDING', comment: '', checklist: [] })));
      Object.assign(u, { currentVersion: version, status: 'SUBMITTED', approvedAt: null });
      touched.push({ m, u });
    }
  }
  items.splice(0, items.length, ...merged);
  return touched;
}

/**
 * A unit's status from its current version's reviews (rule since 2026-11-28): ONE approval from either stage (CS or OPS) completes
 * the unit; the other stage's pending review becomes VOID ("not needed"), so it is no longer counted as pending. A rejection still
 * sends the unit back. Each stage's own decision record is kept for the history.
 */
function unitOutcome(u: Row) {
  const rs = currentReviews(u);
  if (!u.currentVersion || !rs.length) return;
  // Rejected, or an approval reverted: the unit goes back for correction (the approval entry stays as history).
  if (rs.some((r: Row) => SENT_BACK.includes(r.decision))) {
    for (const r of rs) if (r.decision === 'PENDING') r.decision = 'VOID';
    if (u.status !== 'REJECTED') u.status = 'REWORK';
    u.approvedAt = null;
  } else if (rs.some((r: Row) => r.decision === 'APPROVED')) {
    for (const r of rs) if (r.decision === 'PENDING') r.decision = 'VOID';
    u.status = 'APPROVED';
    u.approvedAt = rs.filter((r: Row) => r.decision === 'APPROVED').reduce((mx: Date | null, r: Row) => (r.decidedAt && (!mx || new Date(r.decidedAt) > mx) ? new Date(r.decidedAt) : mx), null);
  } else if (OPEN.includes(u.status)) {
    u.status = rs.some((r: Row) => r.decision !== 'PENDING') ? 'UNDER_REVIEW' : 'SUBMITTED';
  }
}

export function summaryOf(items: Row[]) {
  const all = unitsOf(items).map((x) => x.u);
  return {
    units: all.length, approved: all.filter((u) => u.status === 'APPROVED').length, underReview: all.filter((u) => OPEN.includes(u.status)).length,
    rework: all.filter((u) => u.status === 'REWORK' || u.status === 'REJECTED').length, draft: all.filter((u) => u.status === 'DRAFT').length,
  };
}

/** The rework entry of the units given (the units sent back): every rejected photo / measurement with the reviewer's reason. */
function buildRework(sub: Row, sentBack: { m: Row; u: Row }[]): Row {
    const list: Row[] = [];
    const lines: string[] = [];
    let by: Row = null;
    for (const { m, u } of sentBack) {
      for (const r of currentReviews(u).filter((x: Row) => SENT_BACK.includes(x.decision))) {
        by ??= r;
        const rw = (u.reworks ?? []).find((x: Row) => x.reworkId === r.reworkId);
        const its = rw?.items ?? [];
        lines.push(`${unitLabel(m, u)}: ${r.comment || its.map((i: Row) => i.reason).join(', ')}`);
        for (const it of its) {
          if (it.kind === 'PHOTO') list.push({ _id: new Types.ObjectId(), type: 'REPLACE_PHOTO', photo: it.photoId, category: it.category, mediaKey: m.mediaKey, note: `${u.unitId}: ${it.reason}`.slice(0, 500), resolved: false });
          else list.push({ _id: new Types.ObjectId(), type: 'FIX_MEASUREMENT', mediaKey: m.mediaKey, note: `${u.unitId} ${it.field ?? ''}: ${it.reason}`.slice(0, 500), resolved: false });
        }
        if (!its.length) list.push({ _id: new Types.ObjectId(), type: 'OTHER', mediaKey: m.mediaKey, note: `${u.unitId}: ${r.comment}`.slice(0, 500), resolved: false });
      }
    }
    return { _id: new Types.ObjectId(), versionNo: sub.currentVersion, stage: by?.stage ?? 'CS', kind: 'REWORK', instructions: lines.join('\n').slice(0, 2000) || 'Correct the rejected units', items: list.slice(0, 60), status: 'OPEN', requestedBy: by?.reviewer, createdAt: new Date() };
}

/** Tells the shop's recce person (the login that holds the shop) that these boards were sent back. One notification per reviewer decision (idempotent). */
async function notifyUnitRework(actor: Actor, sub: Row, stage: ReviewStage, boards: { label: string; reworkId: string; notes?: string[]; photoIds?: string[] }[]) {
  if (!boards.length || !sub.assignee) return;
  const [site, p, who] = await Promise.all([
    Site.findById(sub.site).select('shopName dealerName siteCode').lean(),
    Project.findById(sub.project).select('code client clientDetails').lean(),
    User.findById(actor.id).select('name').lean(),
  ]);
  const clientName = p ? await clientNameFor(p) : null;
  const name = site ? siteLabel(site) : 'Shop';
  await notify({
    recipients: [sub.assignee], kind: 'RECCE_REVIEWED', path: undefined, site: sub.site, actorId: actor.id, project: p ? { _id: sub.project, code: p.code, clientName: clientName ?? undefined } : undefined as never,
    title: 'Rework required', body: `${name}: ${who?.name ?? STAGE_LABEL[stage]} (${STAGE_LABEL[stage]}) asked for rework on ${boards.map((b) => b.label).join(', ')}`.slice(0, 400),
    dedupe: (r) => `recce-unit-rework:${String(sub._id)}:${boards.map((b) => b.reworkId).sort().join(',')}:${r}`,
  });
  for (const b of boards) await postReworkCard(sub, { actorId: actor.id, stage, board: b }, { code: p?.code, shop: name, who: who?.name });
}

/** One "Photo Rework Requested" card per reworkId in the shop thread (same channel as "Shop Recce Submitted"). The eventKey makes it idempotent. */
async function postReworkCard(sub: Row, by: { actorId: string; stage: ReviewStage; board: { label: string; reworkId: string; notes?: string[]; photoIds?: string[] }; at?: Date }, ctx: { code?: string; shop: string; who?: string }) {
  const b = by.board;
  const photoIds = [...new Set(b.photoIds ?? [])];
  await postShopMessage(sub.project, sub.site, { id: by.actorId } as Actor, {
    eventKey: `unit-rework:${String(sub._id)}:${b.reworkId}`.slice(0, 160), ...(by.at ? { at: by.at } : {}),
    // Photo refs are the stable ids of the rejected ORIGINAL captures (a Drawing Photo is the same record, never a second ref).
    refs: [{ type: 'VERSION', id: String(sub.currentVersion ?? 1) }, ...photoIds.slice(0, 8).map((id) => ({ type: 'PHOTO', id }))],
    card: { title: 'Photo Rework Requested', tone: 'warn', lines: [
      { label: 'Project', value: ctx.code ?? '-' }, { label: 'Shop', value: ctx.shop }, { label: 'Requested By', value: `${ctx.who ?? 'Reviewer'} (${STAGE_LABEL[by.stage]})` },
      { label: 'Physical Board', value: b.label }, { label: 'Rejected Photos', value: String(photoIds.length) }, { label: 'Submission Version', value: `v${sub.currentVersion ?? 1}` },
      ...(by.at ? [{ label: 'Requested On', value: by.at.toISOString() }] : []),
      { label: 'Reviewer Feedback', value: (b.notes ?? []).join('; ').slice(0, 600) || '-' },
    ] },
  });
}

/**
 * Recovery for rework that was asked before the chat card existed: posts the missing card for every OPEN rework of a unit in REWORK.
 * Idempotent (same eventKey as the decision path), resolved reworks are never replayed, nothing else is written. Best effort.
 */
export async function ensureReworkCards(sub0: Row) {
  try {
    const sub = typeof sub0?.toObject === 'function' ? sub0.toObject() : sub0;
    if (!sub || !hasUnits(sub)) return;
    const open = unitsOf(itemsOf(sub)).filter(({ u }) => u.currentVersion > 0 && u.status === 'REWORK' && (u.reworks ?? []).some((r: Row) => r.status === 'OPEN'));
    if (!open.length) return;
    const [site, p] = await Promise.all([Site.findById(sub.site).select('shopName dealerName siteCode').lean(), Project.findById(sub.project).select('code').lean()]);
    for (const { m, u } of open) for (const rw of u.reworks) {
      if (rw.status !== 'OPEN' || !rw.requestedBy) continue;
      const who = await User.findById(rw.requestedBy).select('name').lean();
      const items = (rw.items ?? []) as Row[];
      await postReworkCard(sub, { actorId: String(rw.requestedBy), stage: rw.stage, at: rw.requestedAt ? new Date(rw.requestedAt) : undefined, board: { label: unitLabel(m, u), reworkId: String(rw.reworkId), notes: items.map((i) => String(i.reason ?? i.note ?? '')).filter(Boolean), photoIds: items.filter((i) => i.photoId).map((i) => String(i.photoId)) } }, { code: p?.code, shop: site ? siteLabel(site) : 'Shop', who: who?.name });
    }
  } catch (e) { console.error('rework card recovery failed', e instanceof Error ? e.message : e); }
}

/**
 * Rework a reviewer already asked for on some units while the shop round is still open (other units not decided yet, so the shop is
 * still SUBMITTED / UNDER_REVIEW and has no rework entry of its own). Read only and derived from the units: nothing is stored, the shop
 * status and every lock stay as they are; the field app only gets to SEE what was asked. The id is stable per submission + version so
 * the phone never sees a "new" request on each refresh. Null when there is nothing to show.
 */
export function pendingUnitRework(sub: Row): Row | null {
  if (!sub || !OPEN.includes(sub.status) || !hasUnits(sub)) return null;
  const sentBack = unitsOf(itemsOf(sub)).filter((x) => x.u.currentVersion > 0 && x.u.status === 'REWORK');
  if (!sentBack.length) return null;
  const rw = buildRework(sub, sentBack);
  rw._id = new Types.ObjectId(createHash('sha1').update(`${String(sub._id)}:${sub.currentVersion}:pending`).digest('hex').slice(0, 24));
  rw.advisory = true;
  rw.units = sentBack.length;
  return rw;
}

export type CorrectionTarget = { mediaKey: string; unitId: string; unitKey: string; reworkId: string; version: number; stage: string; items: { photoId: string; category: string; reason: string }[]; fields: { field: string; reason: string }[]; draftMeasurement: Row | null; measurement: Row | null };

/**
 * The exact rework the field person may correct while the shop round is still open (SUBMITTED / UNDER_REVIEW): the rejected PHOTO items
 * of units that are in REWORK with an OPEN rework. Derived on every call, never stored and never taken from the client. Measurement-only
 * rework is not part of the scope (it stays locked until the round ends). Null when there is nothing to correct.
 */
export function correctionScope(sub0: Row): { targets: CorrectionTarget[]; photoIds: Set<string> } | null {
  const sub = typeof sub0?.toObject === 'function' ? sub0.toObject() : sub0;
  if (!sub || !SCOPE_STATUSES.includes(sub.status) || !hasUnits(sub)) return null;
  const targets: CorrectionTarget[] = [];
  const photoIds = new Set<string>();
  for (const { m, u } of unitsOf(itemsOf(sub))) {
    if (!(u.currentVersion > 0) || u.status !== 'REWORK') continue;
    for (const rw of u.reworks ?? []) {
      if (rw.status !== 'OPEN') continue;
      const items = (rw.items ?? []).filter((i: Row) => i.kind === 'PHOTO' && i.photoId).map((i: Row) => ({ photoId: String(i.photoId), category: String(i.category ?? ''), reason: String(i.reason ?? '') }));
      const fields = (rw.items ?? []).filter((i: Row) => i.kind === 'MEASUREMENT').map((i: Row) => ({ field: String(i.field ?? 'both'), reason: String(i.reason ?? '') }));
      if (!items.length && !fields.length) continue;
      targets.push({ mediaKey: m.mediaKey, unitId: u.unitId, unitKey: u.fieldKey ?? `${m.mediaKey}-${u.unitId}`, reworkId: rw.reworkId, version: rw.sourceVersion ?? u.currentVersion, stage: rw.stage, items, fields, draftMeasurement: u.correctionDraft?.measurement ?? null, measurement: u.measurement ?? null });
      for (const i of items) photoIds.add(i.photoId);
    }
  }
  return targets.length ? { targets, photoIds } : null;
}

/**
 * True when the shop is in REWORK_REQUIRED and the reviewers named exactly what to fix (photos / measurements of boards in REWORK).
 * Such a shop is NOT freely editable: only the named items may be corrected (field app + every write endpoint). A rework given without
 * any named item (comment only) has no scope and keeps the older, fully editable behaviour so nobody gets stuck.
 */
export const scopeLocksShop = (sub: Row): boolean => sub?.status === 'REWORK_REQUIRED' && !!correctionScope(sub);

/** Counts kept apart: affected boards (units), correction items (rejected photos). One shop is one shop however many boards it has. */
export function correctionCounts(sub: Row): { boards: number; items: number } {
  const sc = correctionScope(sub);
  if (!sc) return { boards: 0, items: 0 };
  return { boards: new Set(sc.targets.map((t) => t.unitKey)).size, items: sc.photoIds.size + sc.targets.reduce((n, t) => n + (t.fields.length ? 1 : 0), 0) };
}

/**
 * Sends ONLY the corrected units back to review (the field person fixed the rejected photos while other units are still being reviewed).
 * A rejected photo is answered by a DRAFT photo that replaces it. Each answered unit gets a new unit version with a pending review per
 * stage (the existing rule: one approval from either stage completes it), the replaced photo becomes SUPERSEDED and its replacement
 * SUBMITTED. Units that are approved, still waiting, or not answered are not touched, the shop version does not change, and no shop
 * level submission is created. One compare-and-set on `rev`; a repeated call finds nothing to correct and is refused.
 */
export async function resubmitCorrection(actor: Actor, submissionId: Types.ObjectId | string, unitKey?: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sub = await RecceSubmission.findById(submissionId).lean<Row>().exec();
    if (!sub) throw AppError.notFound('Shop not found');
    const scope = correctionScope(sub);
    if (!scope) throw AppError.conflict('There is no open correction to submit. Reload the shop.');
    const cfg = await getConfig();
    const photos: Row[] = sub.photos ?? [];
    const draftFor = (photoId: string) => [...photos].reverse().find((p) => p.state === 'DRAFT' && String(p.replaces ?? '') === photoId);
    // Board-wise send: only the targets of that unit, and every one of them must be answered.
    const pool = unitKey ? scope.targets.filter((t) => t.unitKey === unitKey) : scope.targets;
    if (unitKey && !pool.length) throw AppError.conflict('This board has no open correction. Reload the shop.');
    const done = (t: CorrectionTarget) => t.items.every((i) => draftFor(i.photoId)) && (!t.fields.length || !!t.draftMeasurement);
    if (unitKey && !pool.every(done)) throw AppError.badRequest(pool.some((t) => t.fields.length && !t.draftMeasurement) ? 'Save the corrected measurement before sending this board' : 'Replace every rejected photo of this board before sending');
    const answered = pool.filter(done);
    if (!answered.length) throw AppError.badRequest('Replace the rejected photo before sending the correction');
    // A rejected photo that carried the signage marking must come back marked again (the marking is part of the evidence).
    const unmarked = answered.flatMap((t) => t.items).filter((i) => { const o = photos.find((p) => String(p._id) === i.photoId); const d = draftFor(i.photoId)!; return (o?.annotations?.length ?? 0) > 0 && !((d.annotations?.length ?? 0) > 0 && d.edited); });
    if (unmarked.length) throw AppError.badRequest('Mark the signage again on the replacement photo before sending the correction');
    const bad = answered.flatMap((t) => t.items.map((i) => draftFor(i.photoId)!)).filter((d) => cfg.requireGps && isLivePhoto(d) && !hasUsableGps(d));
    if (bad.length) throw AppError.badRequest('A replacement photo has no usable GPS location. Retake it with location on.');

    const items = itemsOf(sub);
    const now = new Date();
    const stages = ((sub.versions ?? []).find((v: Row) => v.version === sub.currentVersion)?.stages ?? REVIEW_STAGES) as ReviewStage[];
    const swap: { oldId: Types.ObjectId; newId: Types.ObjectId }[] = [];
    const doneIds = new Set<string>();
    for (const t of answered) for (const i of t.items) { const d = draftFor(i.photoId)!; swap.push({ oldId: new Types.ObjectId(i.photoId), newId: d._id }); doneIds.add(i.photoId); }
    // The unit photos after the swap (replaced -> SUPERSEDED, replacement -> SUBMITTED), used for each unit's new version.
    const after = photos.map((p) => (doneIds.has(String(p._id)) ? { ...p, state: 'SUPERSEDED' } : swap.some((s) => String(s.newId) === String(p._id)) ? { ...p, state: 'SUBMITTED' } : p));
    const nonDraft = after.filter((p) => p.state !== 'DRAFT');
    const byId = new Map(nonDraft.map((p) => [String(p._id), p]));
    const sentBack: { m: Row; u: Row }[] = [];
    for (const t of answered) {
      const found = unitsOf(items).find(({ m, u }) => m.mediaKey === t.mediaKey && u.unitId === t.unitId);
      if (!found || found.u.status !== 'REWORK') continue;
      const { m, u } = found;
      const mine = (p: Row) => targetOf(p, items)?.u === u;
      u.photos = nonDraft.filter(mine).map((p) => clone(p));
      const prev = (u.versions ?? []).at(-1);
      const version = (u.currentVersion ?? 0) + 1;
      if (t.fields.length && u.correctionDraft?.measurement) { u.measurement = { ...u.correctionDraft.measurement }; delete u.correctionDraft; }
      const next = {
        version, shopVersion: sub.currentVersion, submittedBy: actor.id, submittedAt: now, installationType: u.installationType ?? null, measurement: u.measurement, answers: u.answers ?? [],
        photoIds: nonDraft.filter((p) => mine(p) && p.state === 'SUBMITTED').map((p) => p._id),
      };
      for (const rw of u.reworks ?? []) if (rw.status === 'OPEN' && rw.reworkId === t.reworkId) Object.assign(rw, { status: 'RESUBMITTED', resolvedInVersion: version, resolvedAt: now });
      (u.versions ??= []).push({ ...next, changedFields: changedFieldsOf(prev, next, byId) });
      (u.reviews ??= []).push(...stages.map((stage) => ({ version, stage, decision: 'PENDING', comment: '', checklist: [] })));
      Object.assign(u, { currentVersion: version, status: 'SUBMITTED', approvedAt: null });
      sentBack.push({ m, u });
    }
    if (!sentBack.length) throw AppError.conflict('There is no open correction to submit. Reload the shop.');
    const roll = rollUp(sub, items, stages);
    if (!roll) throw AppError.conflict('The shop could not be updated. Reload and try again.');
    const arrayFilters: Row[] = [];
    const set: Record<string, unknown> = { mediaItems: items, summary: summaryOf(items), status: roll.status, pendingStage: roll.pendingStage, reviews: roll.reviews };
    swap.forEach((s, k) => {
      arrayFilters.push({ [`o${k}._id`]: s.oldId, [`o${k}.state`]: 'SUBMITTED' }, { [`n${k}._id`]: s.newId, [`n${k}.state`]: 'DRAFT' });
      set[`photos.$[o${k}].state`] = 'SUPERSEDED';
      set[`photos.$[o${k}].supersededBy`] = s.newId;
      set[`photos.$[n${k}].state`] = 'SUBMITTED';
    });
    // A round that ended in REWORK_REQUIRED and goes back to review: the shop-level rework entry is answered now (history is kept).
    if (sub.status === 'REWORK_REQUIRED' && roll.status !== 'REWORK_REQUIRED' && (sub.reworks ?? []).some((w: Row) => w.status === 'OPEN')) {
      arrayFilters.push({ 'w.status': 'OPEN' });
      set['reworks.$[w].status'] = 'RESOLVED';
      set['reworks.$[w].resolvedAt'] = now;
      set['reworks.$[w].items.$[].resolved'] = true;
      set['reworks.$[w].items.$[].resolvedInVersion'] = sub.currentVersion;
    }
    const r = await RecceSubmission.updateOne({ _id: sub._id, rev: sub.rev, status: { $in: SCOPE_STATUSES as never } }, { $set: set, $unset: { boards: 1 }, $inc: { rev: 1 } }, { runValidators: false, strict: false, arrayFilters });
    if (!r.modifiedCount) continue; // another write landed first: read again
    return { sub, sentBack, version: sentBack.map(({ u }) => u.currentVersion) };
  }
  throw AppError.conflict('The shop was changed at the same time. Reload and try again.');
}

/**
 * Shop-level state from the units: status, pending stage, each stage's decision on the current shop version (kept for the inbox,
 * dashboards and lists) and, when the round ends with units sent back, the rework list the field app answers.
 */
function rollUp(sub: Row, items: Row[], stages: ReviewStage[], only?: Set<Row>) {
  const units = unitsOf(items).filter((x) => x.u.currentVersion > 0);
  if (!units.length) return null;
  const open = units.filter((x) => OPEN.includes(x.u.status));
  let status: string;
  if (units.every((x) => x.u.status === 'APPROVED')) status = 'APPROVED';
  else if (open.length) status = units.some((x) => currentReviews(x.u).some((r: Row) => r.decision !== 'PENDING') && x.u.versions.at(-1)?.shopVersion === sub.currentVersion) ? 'UNDER_REVIEW' : 'SUBMITTED';
  else if (units.some((x) => x.u.status === 'REWORK')) status = 'REWORK_REQUIRED';
  else status = 'REJECTED';
  const pendingStage = open.length ? (stages.find((s) => open.some((x) => reviewOf(x.u, s)?.decision === 'PENDING')) ?? null) : null;

  // Each stage on the current shop version: still deciding (PENDING), done (APPROVED / REWORK) or not needed (VOID).
  const stageDecision = (s: ReviewStage) => {
    const mine = units.map((x) => reviewOf(x.u, s)).filter(Boolean);
    // Approved shop: this stage shows APPROVED only when it approved at least one unit; otherwise it was not needed.
    if (status === 'APPROVED') return mine.some((r: Row) => r.decision === 'APPROVED') ? 'APPROVED' : 'VOID';
    if (mine.some((r: Row) => r.decision === 'PENDING')) return status === 'REWORK_REQUIRED' ? 'VOID' : 'PENDING';
    if (mine.some((r: Row) => SENT_BACK.includes(r.decision))) return status === 'REJECTED' ? 'REJECTED' : 'REWORK';
    return mine.every((r: Row) => r.decision === 'APPROVED') ? 'APPROVED' : 'VOID';
  };
  const lastBy = (s: ReviewStage) => units.map((x) => reviewOf(x.u, s)).filter((r: Row) => r?.decidedAt).sort((a: Row, b: Row) => +new Date(b.decidedAt) - +new Date(a.decidedAt))[0];
  const reviews = clone(sub.reviews ?? []).map((r: Row) => {
    if (r.versionNo !== sub.currentVersion || !stages.includes(r.stage)) return r;
    const d = stageDecision(r.stage);
    const by = lastBy(r.stage);
    return { ...r, decision: d, ...(d !== 'PENDING' && by ? { reviewer: by.reviewer, reviewerRole: by.reviewerRole, decidedAt: by.decidedAt, comment: (by.comment ?? '').slice(0, 2000) } : {}) };
  });

  // Rework list for the field app (one entry per round): every rejected photo / measurement of the units sent back.
  let rework: Row = null;
  // `only`: boards reverted while the shop is already in rework (a separate entry with just those boards).
  if (status === 'REWORK_REQUIRED' && (sub.status !== 'REWORK_REQUIRED' || only)) {
    rework = buildRework(sub, units.filter((x) => x.u.status === 'REWORK' && (!only || only.has(x.u))));
  }
  return { status, pendingStage, reviews, rework, summary: summaryOf(items), final: status === 'APPROVED' && sub.status !== 'APPROVED' };
}

/** Writes the media items + rolled-up shop state with a compare-and-set on `rev`. Returns null when another write landed first. */
async function commit(sub: Row, items: Row[], stages: ReviewStage[], extra: { requireReviewable?: boolean; allowStatuses?: string[]; only?: Set<Row> } = {}) {
  const roll = rollUp(sub, items, stages, extra.only);
  const set: Record<string, unknown> = { mediaItems: items, summary: summaryOf(items) };
  if (roll && (!extra.requireReviewable || OPEN.includes(sub.status) || extra.allowStatuses?.includes(sub.status))) {
    Object.assign(set, { status: roll.status, pendingStage: roll.pendingStage, reviews: roll.reviews });
    if (roll.final) set.finalApprovedAt = new Date();
    // A reverted approval: the shop is no longer finally approved.
    if (roll.status !== 'APPROVED' && sub.status === 'APPROVED') set.finalApprovedAt = null;
  }
  const filter: Record<string, unknown> = { _id: sub._id, rev: sub.rev };
  if (extra.requireReviewable) filter.status = { $in: extra.allowStatuses ?? REVIEWABLE };
  const r = await RecceSubmission.updateOne(
    filter,
    { $set: set, $unset: { boards: 1 }, ...(roll?.rework && set.status === 'REWORK_REQUIRED' ? { $push: { reworks: roll.rework } } : {}), $inc: { rev: 1 } },
    { runValidators: false, strict: false },
  );
  return r.modifiedCount ? roll : null;
}

/** The shop's units, moving older records on the fly (unit data in `boards`, or a shop reviewed the old shop-level way). */
function itemsOf(sub: Row): Row[] {
  if (sub.boards?.length) return fromBoards(sub);
  const items = (sub.mediaItems ?? []).filter((m: Row) => m.mediaKey);
  if (items.length && items.length === (sub.mediaItems ?? []).length) return clone(items);
  if (sub.currentVersion > 0) return buildFromLegacy(sub);
  return mergeFieldItems([], flatItems(sub.mediaItems));
}

/** The stored media items of a shop (older records moved on the fly). Used by the field draft merge. */
export const storedItemsOf = (sub: Row): Row[] => itemsOf(sub);

/* ------------------------------------------------ after a field submit ------------------------------------------------ */

/** Called right after the field app submits a version: new / sent-back units get a unit version waiting for both stages. */
export async function syncAfterSubmit(submissionId: Types.ObjectId | string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sub = await RecceSubmission.findById(submissionId).lean<Row>().exec();
    if (!sub?.currentVersion) return;
    const flat = (sub.versions ?? []).find((v: Row) => v.version === sub.currentVersion);
    if (!flat) return;
    const stages = (flat.stages ?? REVIEW_STAGES) as ReviewStage[];
    let items: Row[];
    if (hasUnits(sub)) {
      items = itemsOf(sub);
      applyFlatVersion(items, flat, sub.photos ?? [], stages);
    } else {
      // Not moved yet: build the whole history (the new version is the last one in it), so nothing is lost.
      items = buildFromLegacy(sub);
    }
    if (await commit(sub, items, stages)) return;
  }
  console.error('unit sync failed after retries', String(submissionId));
}

/* ------------------------------------------------ unit decisions ------------------------------------------------ */

/** boardKey = mediaItems[].mediaKey, unitKey = units[].unitId (the web keeps these names). */
const unitRef = z.object({ boardKey: z.string().trim().min(1).max(20), unitKey: z.string().trim().min(1).max(20), versionNo: z.coerce.number().int().min(1) });
export const unitDecisionBody = z.object({
  /** REVERT: takes back the approval of an approved unit and sends it for correction (same items as a rejection). */
  decision: z.enum(['APPROVE', 'REJECT', 'REVERT']),
  units: z.array(unitRef).min(1).max(50),
  comment: z.string().trim().max(1500).default(''),
  revertReason: z.string().trim().max(200).optional(),
  rejectMode: z.enum(['PHOTO', 'MEASUREMENT', 'BOTH']).optional(),
  checklist: z.array(z.object({ key: z.string().max(40), passed: z.boolean() })).max(30).default([]),
  /** REJECT: what is wrong in each unit (photo id or measurement field), with a reason. */
  items: z.array(z.object({ boardKey: z.string().max(20), unitKey: z.string().max(20), kind: z.enum(['PHOTO', 'MEASUREMENT']), ref: objectId.optional(), field: z.enum(MEASURE_FIELDS).optional(), reason: z.string().trim().min(3, 'Give a reason').max(500) })).max(200).default([]),
});
export type UnitDecisionInput = z.infer<typeof unitDecisionBody>;
export const submissionParam = z.object({ id: objectId });

/** The reviewer decides one or more units of a shop for their own stage. */
export async function decideUnits(actor: Actor, id: string, input: UnitDecisionInput) {
  const stage = stageOf(actor.role);
  if (!stage) throw AppError.forbidden('Only Client Servicing or Recce Operations can review units');
  const sub = await RecceSubmission.findById(id).select('project').lean();
  if (!sub) throw AppError.notFound('Submission not found');
  await assertCanSeeProject(actor, sub.project);
  await assertProjectOpen(sub.project);
  await applyUnitDecisions(id, actor, stage, input, { notify: true });
  return workspace(actor, id);
}

/** Validation and the write, without the access checks (also used by the demo seed). */
export async function applyUnitDecisions(id: string | Types.ObjectId, actor: Actor, stage: ReviewStage, input: UnitDecisionInput, opts: { notify: boolean; at?: Date }) {
  const cfg = await getConfig();
  const labels = new Map(cfg.checklist.map((c) => [c.key, c.label]));
  const checklist = input.checklist.filter((c) => labels.has(c.key)).map((c) => ({ key: c.key, label: labels.get(c.key)!, passed: c.passed }));
  if (input.decision === 'APPROVE') {
    const failed = cfg.checklist.filter((c) => (c.stage === 'ALL' || c.stage === stage) && !(c.gps && !cfg.requireGps)).filter((c) => !checklist.find((x) => x.key === c.key)?.passed);
    if (failed.length) throw AppError.badRequest(`Tick every checklist item before approving: ${failed.map((f) => f.label).join(', ')}`);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const sub = await RecceSubmission.findById(id).lean<Row>().exec();
    if (!sub) throw AppError.notFound('Submission not found');
    const revert = input.decision === 'REVERT';
    // A revert works on any approved unit: shop under review, finally approved, or already in rework for another board.
    const allowed = revert ? [...REVIEWABLE, 'APPROVED', 'REWORK_REQUIRED', 'IN_PROGRESS'] : REVIEWABLE;
    if (!allowed.includes(sub.status)) throw AppError.conflict(revert ? 'This approval cannot be reverted now. Reload and check the shop status.' : 'This shop is not waiting for review');
    if (revert && (input.revertReason ?? '').length < 3) throw AppError.badRequest('Choose the reason for reverting the approval');
    const items = itemsOf(sub);
    const at = opts.at ?? new Date();
    const decided: { m: Row; u: Row; r: Row; rw: Row }[] = [];
    for (const ref of input.units) {
      const m = items.find((x: Row) => x.mediaKey === ref.boardKey);
      const u = m?.units.find((x: Row) => x.unitId === ref.unitKey);
      if (!m || !u) throw AppError.notFound(`Unit ${ref.boardKey}/${ref.unitKey} not found`);
      if (u.currentVersion !== ref.versionNo) throw AppError.conflict(`${unitLabel(m, u)} is on version ${u.currentVersion} now. Reload before deciding.`);
      if (revert ? u.status !== 'APPROVED' : !OPEN.includes(u.status)) throw AppError.conflict(revert ? `${unitLabel(m, u)} is not approved now. Reload and check its status.` : `${unitLabel(m, u)} is not waiting for review`);
      const v = u.versions.at(-1);
      // Revert: a new entry for my stage (the approval entry stays as it is). Otherwise my pending review on this version.
      const r = revert ? { version: u.currentVersion, stage } : reviewOf(u, stage);
      if (!r) throw AppError.badRequest(`${STAGE_LABEL[stage]} is not part of this review`);
      if (!revert && r.decision !== 'PENDING') throw AppError.conflict(`${STAGE_LABEL[stage]} has already decided ${unitLabel(m, u)} V${u.currentVersion}`);
      const flat = (sub.versions ?? []).find((x: Row) => x.version === v?.shopVersion);
      if (!revert && flat?.sequential) {
        const order = (flat.stages ?? []) as string[];
        const before = order.slice(0, order.indexOf(stage));
        if (before.some((s) => (reviewOf(u, s)?.decision ?? 'APPROVED') !== 'APPROVED')) throw AppError.conflict('An earlier review stage must approve this unit first');
      }
      let rw: Row = null;
      if (input.decision === 'REJECT' || revert) {
        const its = input.items.filter((i) => i.boardKey === m.mediaKey && i.unitKey === u.unitId).map((i) => {
          if (i.kind === 'PHOTO') {
            if (!i.ref || !(v?.photoIds ?? []).map(String).includes(i.ref.toLowerCase())) throw AppError.badRequest(`A chosen photo is not part of ${unitLabel(m, u)} V${u.currentVersion}`);
            const p = (u.photos ?? []).find((x: Row) => String(x._id) === i.ref!.toLowerCase());
            return { kind: 'PHOTO', photoId: new Types.ObjectId(i.ref), category: p?.category, reason: i.reason };
          }
          return { kind: 'MEASUREMENT', field: i.field ?? 'both', reason: i.reason };
        });
        if (!its.length && input.comment.length < 5) throw AppError.badRequest(`Say what is wrong in ${unitLabel(m, u)}: choose a photo or measurement, or write a comment`);
        rw = { reworkId: `${reworkIdOf(u, u.currentVersion, stage)}${revert ? '_revert' : ''}`, sourceVersion: u.currentVersion, stage, requestedBy: new Types.ObjectId(actor.id), requestedAt: at, status: 'OPEN', items: its };
        (u.reworks ??= []).push(rw);
      }
      Object.assign(r, {
        decision: input.decision === 'APPROVE' ? 'APPROVED' : revert ? 'REVERTED' : 'REJECTED', reviewer: new Types.ObjectId(actor.id), reviewerRole: actor.role, decidedAt: at, comment: input.comment,
        checklist: input.decision === 'APPROVE' ? checklist : [],
        ...(revert ? { revertReason: input.revertReason } : {}),
        ...(rw ? { reworkId: rw.reworkId, rejectMode: input.rejectMode ?? (rw.items.some((i: Row) => i.kind === 'PHOTO') && rw.items.some((i: Row) => i.kind === 'MEASUREMENT') ? 'BOTH' : rw.items.some((i: Row) => i.kind === 'MEASUREMENT') ? 'MEASUREMENT' : 'PHOTO') } : {}),
      });
      if (revert) u.reviews.push(r);
      unitOutcome(u);
      decided.push({ m, u, r, rw });
    }
    const flat = (sub.versions ?? []).find((x: Row) => x.version === sub.currentVersion);
    const stages = (flat?.stages ?? REVIEW_STAGES) as ReviewStage[];
    // Shop already in rework: the field app gets a rework entry for just the reverted boards.
    const only = revert && ['REWORK_REQUIRED', 'IN_PROGRESS'].includes(sub.status) ? new Set(decided.map((d) => d.u)) : undefined;
    const roll = await commit(sub, items, stages, { requireReviewable: true, allowStatuses: allowed, only });
    if (!roll) continue;

    for (const { m, u, r, rw } of decided) {
      await logEvent(actor, {
        submission: sub._id, project: sub.project, site: sub.site, type: r.decision === 'APPROVED' ? 'UNIT_APPROVED' : r.decision === 'REVERTED' ? 'UNIT_REVERTED' : 'UNIT_REJECTED', version: sub.currentVersion, mediaKey: `${m.mediaKey}/${u.unitId}`, visibility: 'ALL',
        reason: r.decision !== 'APPROVED' ? [r.revertReason ? `Reverted: ${r.revertReason}` : '', r.comment, ...(rw?.items ?? []).map((i: Row) => `${i.kind === 'PHOTO' ? (CATEGORY_LABEL[i.category as keyof typeof CATEGORY_LABEL] ?? 'Photo') : `Measurement (${i.field})`}: ${i.reason}`)].filter(Boolean).join('; ').slice(0, 1000) : r.comment || undefined,
        changes: [{ field: `${unitLabel(m, u)} V${u.currentVersion}.${stage}`, oldValue: r.decision === 'REVERTED' ? 'APPROVED' : 'PENDING', newValue: r.decision }],
      });
    }
    if (roll.final) await logEvent(actor, { submission: sub._id, project: sub.project, site: sub.site, type: 'FINAL_APPROVAL', version: sub.currentVersion });
    // Some boards were sent back but others are still being reviewed: the shop stays open (no lock changes), yet the recce person is told now.
    if (opts.notify && input.decision === 'REJECT' && roll.status !== 'REWORK_REQUIRED' && roll.status !== 'APPROVED') {
      await notifyUnitRework(actor, sub, stage, decided.filter((d) => d.rw).map((d) => ({ label: unitLabel(d.m, d.u), reworkId: String(d.rw.reworkId), notes: (d.rw.items ?? []).map((i: Row) => String(i.reason ?? i.note ?? '')).filter(Boolean), photoIds: (d.rw.items ?? []).filter((i: Row) => i.photoId).map((i: Row) => String(i.photoId)) }))).catch((e) => console.error('unit rework notification failed', String(sub._id), e instanceof Error ? e.message : e));
    }
    if (opts.notify && (roll.status === 'REWORK_REQUIRED' || roll.status === 'APPROVED') && roll.status !== sub.status) {
      const fresh = await RecceSubmission.findById(sub._id);
      if (fresh) {
        const back = unitsOf(items).filter((x) => x.u.status === 'REWORK').map((x) => unitLabel(x.m, x.u));
        await afterDecision(actor, fresh, { versionNo: sub.currentVersion, stage, decision: roll.status === 'APPROVED' ? 'APPROVE' : 'REWORK', comment: roll.status === 'APPROVED' ? '' : (roll.rework?.instructions ?? ''), title: roll.status === 'APPROVED' ? 'Final approval' : 'Rework required', tone: roll.status === 'APPROVED' ? 'good' : 'warn', extra: back.length ? [{ label: 'Units to correct', value: back.join(', ') }] : [] }).catch((e) => console.error('unit decision notify failed', e));
        if (roll.status === 'APPROVED') await notifyFinalApproval(actor, fresh, sub.currentVersion, stages).catch(() => undefined);
      }
    }
    return roll;
  }
  throw AppError.conflict('The shop changed while you were deciding. Reload and try again.');
}

/**
 * Re-applies the unit rule to a shop under review (used once after the "one approval is enough" change): a unit that one stage
 * already approved becomes APPROVED and the shop status is rolled up again. Returns true when something changed.
 */
export async function recalcUnits(id: Types.ObjectId | string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sub = await RecceSubmission.findById(id).lean<Row>().exec();
    if (!sub || !REVIEWABLE.includes(sub.status) || !hasUnits(sub)) return false;
    const items = itemsOf(sub);
    const before = JSON.stringify(unitsOf(items).map(({ u }) => u.status));
    for (const { u } of unitsOf(items)) if (OPEN.includes(u.status)) unitOutcome(u);
    if (JSON.stringify(unitsOf(items).map(({ u }) => u.status)) === before) return false;
    const flat = (sub.versions ?? []).find((x: Row) => x.version === sub.currentVersion);
    if (await commit(sub, items, (flat?.stages ?? REVIEW_STAGES) as ReviewStage[], { requireReviewable: true })) return true;
  }
  return false;
}

/* ------------------------------------------------ voice note on a unit rejection ------------------------------------------------ */

export const voiceBody = unitRef;

export async function addUnitVoiceNote(actor: Actor, id: string, ref: z.infer<typeof unitRef>, file: UploadedFile | undefined) {
  const stage = stageOf(actor.role);
  if (!stage) throw AppError.forbidden('Only Client Servicing or Recce Operations can add a review voice note');
  if (!file) throw AppError.badRequest('Attach the voice note file');
  const sub = await RecceSubmission.findById(id).select('project site mediaItems').lean<Row>().exec();
  if (!sub) throw AppError.notFound('Submission not found');
  await assertCanSeeProject(actor, sub.project);
  const mi = (sub.mediaItems ?? []).findIndex((m: Row) => m.mediaKey === ref.boardKey);
  const ui = mi >= 0 ? (sub.mediaItems[mi].units ?? []).findIndex((u: Row) => u.unitId === ref.unitKey) : -1;
  // My latest rejection / revert on that version (a revert is a later entry than the approval).
  let ri = -1;
  (ui >= 0 ? (sub.mediaItems[mi].units[ui].reviews ?? []) : []).forEach((r: Row, i: number) => { if (r.version === ref.versionNo && r.stage === stage) ri = i; });
  const review = ri >= 0 ? sub.mediaItems[mi].units[ui].reviews[ri] : null;
  if (!review || String(review.reviewer) !== actor.id || !SENT_BACK.includes(review.decision)) throw AppError.conflict(`Add a voice note only to your own ${STAGE_LABEL[stage]} rejection or revert`);
  if (review.voiceNote?.key) throw AppError.conflict('A voice note is already attached to this decision');
  const [project, site] = await Promise.all([Project.findById(sub.project).select('code client clientDetails').lean(), Site.findById(sub.site).select('siteCode').lean()]);
  const stored = await storeEmbeddedFile({
    category: 'RECCE_REVIEW_VOICE_NOTE', clientName: (project ? await clientNameFor(project) : null) ?? 'Client', folderKey: `${project?.code ?? 'project'}_${site?.siteCode ?? 'shop'}`,
    file, actor, workflowAuthorized: true, owner: { entity: 'RecceSubmission', id: sub._id },
  });
  const unitPath = `mediaItems.${mi}.units.${ui}`;
  const path = `${unitPath}.reviews.${ri}.voiceNote`;
  const r = await RecceSubmission.updateOne({ _id: sub._id, [`${path}.key`]: { $exists: false }, [`${unitPath}.unitId`]: ref.unitKey }, { $set: { [path]: stored } });
  if (!r.modifiedCount) {
    await discardStoredFiles([stored]);
    throw AppError.conflict('The shop changed. Reload and try again.');
  }
  await logEvent(actor, { submission: sub._id, project: sub.project, site: sub.site, type: 'VOICE_NOTE_ADDED', version: ref.versionNo, mediaKey: `${ref.boardKey}/${ref.unitKey}` });
  return { attached: true };
}

/* ------------------------------------------------ admin override / reopen ------------------------------------------------ */

async function writeItems(id: Types.ObjectId, rev: number, items: Row[]) {
  const r = await RecceSubmission.updateOne({ _id: id, rev }, { $set: { mediaItems: items, summary: summaryOf(items) }, $unset: { boards: 1 }, $inc: { rev: 1 } }, { strict: false });
  return r.modifiedCount > 0;
}

/** Admin override of the shop: every unit still waiting is decided the same way (with the reason), so the units match the shop. */
export async function overrideUnits(id: Types.ObjectId, actor: Actor, action: 'APPROVE' | 'REJECT', reason: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sub = await RecceSubmission.findById(id).lean<Row>().exec();
    if (!sub || !hasUnits(sub)) return;
    const items = itemsOf(sub);
    for (const { u } of unitsOf(items)) {
      if (!OPEN.includes(u.status)) continue;
      for (const r of currentReviews(u)) {
        if (r.decision !== 'PENDING') continue;
        Object.assign(r, { decision: action === 'APPROVE' ? 'APPROVED' : 'REJECTED', reviewer: new Types.ObjectId(actor.id), reviewerRole: actor.role, decidedAt: new Date(), comment: reason, override: { by: new Types.ObjectId(actor.id), reason } });
      }
      if (action === 'REJECT') u.status = 'REJECTED';
      unitOutcome(u);
    }
    if (await writeItems(id, sub.rev, items)) return;
  }
}

/** Reopen: units that were rejected (or the whole approved shop) go back to the field person for a new unit version. */
export async function reopenUnits(id: Types.ObjectId, previousStatus: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sub = await RecceSubmission.findById(id).lean<Row>().exec();
    if (!sub || !hasUnits(sub)) return;
    const items = itemsOf(sub);
    for (const { u } of unitsOf(items)) {
      if (!u.currentVersion) continue;
      for (const r of currentReviews(u)) if (r.decision === 'PENDING') r.decision = 'VOID';
      if (u.status === 'REJECTED' || OPEN.includes(u.status) || previousStatus === 'APPROVED') u.status = 'REWORK';
    }
    if (await writeItems(id, sub.rev, items)) return;
  }
}

/* ------------------------------------------------ moving older records ------------------------------------------------ */

const UNIT_STATUS_OF: Record<string, string> = { IN_PROGRESS: 'DRAFT', REWORK_REQUIRED: 'REWORK' };
const answersOf = (l: Row[]) => (l ?? []).map((a: Row) => ({ questionId: a.questionId ?? a.key, question: a.question, answer: a.answer }));

/**
 * Converts the earlier unit record (`boards[]` → units → versions[] → reviews[] → items[]) into mediaItems → units with
 * flat reviews (by version) and reworks. The field app's current draft lines are merged on top.
 */
export function fromBoards(sub: Row): Row[] {
  const flat = flatItems(sub.mediaItems);
  const items: Row[] = (sub.boards ?? []).map((b: Row) => {
    const line = flat.find((f) => f.key === b.key);
    const sideType = b.sided === 'DOUBLE' ? 'DOUBLE' : 'SINGLE';
    return {
      mediaKey: b.key, mediaType: mediaTypeOf(b.name), sideType, quantity: b.quantity ?? b.units?.length ?? 1, name: b.name ?? line?.name,
      condition: b.condition ?? line?.condition ?? undefined, position: b.position ?? line?.position ?? undefined, notes: line?.notes ?? undefined, installationNotes: line?.installationNotes ?? undefined,
      units: (b.units ?? []).map((u: Row) => {
        const unitId = unitIdOf(sideType, u.unitNo);
        const photosById = new Map<string, Row>((u.photos ?? []).map((p: Row): [string, Row] => [String(p._id), p]));
        const reviews: Row[] = [];
        const reworks: Row[] = [];
        const versions = (u.versions ?? []).map((v: Row, i: number, all: Row[]) => {
          const later = all[i + 1];
          for (const r of v.reviews ?? []) {
            let reworkId: string | undefined;
            if (r.decision === 'REJECTED') {
              reworkId = reworkIdOf({ unitId }, v.version, r.stage);
              reworks.push({
                reworkId, sourceVersion: v.version, stage: r.stage, requestedBy: r.reviewer, requestedAt: r.decidedAt, status: later ? 'RESUBMITTED' : u.status === 'REJECTED' ? 'CANCELLED' : 'OPEN',
                items: (r.items ?? []).map((it: Row) => (it.kind === 'PHOTO' ? { kind: 'PHOTO', photoId: it.ref, category: it.category, reason: it.reason } : { kind: 'MEASUREMENT', field: it.field ?? 'both', reason: it.reason })),
                resolvedInVersion: later?.version, resolvedAt: later?.submittedAt,
              });
            }
            reviews.push({ version: v.version, stage: r.stage, decision: r.decision, reviewer: r.reviewer, reviewerRole: r.reviewerRole, decidedAt: r.decidedAt, comment: r.comment ?? '', checklist: r.checklist ?? [], rejectMode: r.rejectMode, reworkId, voiceNote: r.voiceNote, override: r.override });
          }
          const next = { measurement: v.measurement, answers: answersOf(v.answers), photoIds: v.photos ?? [] };
          const prev = all[i - 1];
          return {
            version: v.version, shopVersion: v.shopVersion, submittedBy: v.submittedBy, submittedAt: v.submittedAt, installationType: null, ...next,
            changedFields: prev ? changedFieldsOf({ measurement: prev.measurement, answers: answersOf(prev.answers), photoIds: prev.photos ?? [] }, next, photosById) : [],
          };
        });
        const fieldUnit = line?.units?.find((x) => x.unitNo === u.unitNo);
        return {
          unitId, unitNo: u.unitNo, fieldKey: fieldUnit?.key, status: UNIT_STATUS_OF[u.status] ?? u.status, currentVersion: u.currentVersion ?? 0, approvedAt: u.approvedAt,
          installationType: null, measurement: u.measurement, answers: answersOf(u.answers), notes: u.notes, photos: u.photos ?? [], versions, reviews, reworks,
        };
      }),
    };
  });
  return mergeFieldItems(items, flat);
}

/**
 * Builds the units of a shop reviewed the old way (shop-level reviews and item decisions): each shop version becomes a unit version
 * for the units it (re)submitted, and that version's stage decisions apply to those units, with the rejected photos / measurements
 * that belong to each unit. Nothing of the flat record is changed.
 */
export function buildFromLegacy(sub: Row): Row[] {
  // A first submit on the new record starts from its DRAFT units (keeps what the draft holds, eg installationType).
  const drafts = (sub.mediaItems ?? []).filter((m: Row) => m.mediaKey && (m.units ?? []).every((u: Row) => !u.currentVersion));
  const items: Row[] = drafts.length === (sub.mediaItems ?? []).length ? clone(drafts) : [];
  const versions = [...(sub.versions ?? [])].sort((a: Row, b: Row) => a.version - b.version);
  for (const flat of versions) {
    const stages = (flat.stages ?? REVIEW_STAGES) as ReviewStage[];
    const touched = applyFlatVersion(items, flat, sub.photos ?? [], stages);
    const shopReviews = (sub.reviews ?? []).filter((r: Row) => r.versionNo === flat.version);
    const itemRows = (sub.itemReviews ?? []).filter((i: Row) => i.versionNo === flat.version && i.decision === 'REJECTED');
    for (const { m, u } of touched) {
      const v = u.versions.at(-1);
      for (const r of currentReviews(u)) {
        const old = shopReviews.find((x: Row) => x.stage === r.stage);
        if (!old || old.decision === 'PENDING') continue;
        const rejected = old.decision === 'REJECTED' || old.decision === 'REWORK';
        Object.assign(r, { decision: old.decision === 'VOID' ? 'VOID' : rejected ? 'REJECTED' : 'APPROVED', reviewer: old.reviewer, reviewerRole: old.reviewerRole, decidedAt: old.decidedAt, comment: old.comment ?? '', checklist: old.checklist ?? [], ...(old.override?.reason ? { override: old.override } : {}) });
        if (!rejected) continue;
        const its = itemRows.filter((i: Row) => i.stage === r.stage).flatMap((i: Row) => {
          if (i.kind === 'PHOTO') return (v.photoIds ?? []).map(String).includes(String(i.ref)) ? [{ kind: 'PHOTO', photoId: i.ref, category: (u.photos ?? []).find((p: Row) => String(p._id) === String(i.ref))?.category, reason: i.reason || 'Rejected' }] : [];
          return i.ref === m.mediaKey || String(i.ref).startsWith(`${m.mediaKey}-`) ? [{ kind: 'MEASUREMENT', field: 'both', reason: i.reason || 'Rejected' }] : [];
        });
        r.reworkId = reworkIdOf(u, u.currentVersion, r.stage);
        (u.reworks ??= []).push({ reworkId: r.reworkId, sourceVersion: u.currentVersion, stage: r.stage, requestedBy: old.reviewer, requestedAt: old.decidedAt, status: 'OPEN', items: its });
      }
      if (shopReviews.some((x: Row) => x.decision === 'REJECTED')) u.status = 'REJECTED';
      unitOutcome(u);
    }
  }
  // The field app's current draft (units not submitted yet) on top.
  const out = mergeFieldItems(items, flatItems(sub.mediaItems));
  // The shop was reopened after a decision: its units wait for a new version.
  if (sub.status === 'IN_PROGRESS' && sub.currentVersion > 0) for (const { u } of unitsOf(out)) if (u.currentVersion > 0 && u.status !== 'APPROVED') u.status = 'REWORK';
  return out;
}

/* ------------------------------------------------ presenting ------------------------------------------------ */

/**
 * The units for the review screens, in the shape the web reads (board = media item, key = mediaKey / unitId, each version with its
 * stage reviews and the rejected items): photo links, reviewer names, voice note links.
 */
/**
 * 2026-12-26: the field person's "Additional site remarks" of a unit: the phone keeps it in its own board detail
 * (boardDetails[board].data.units[].checklist, questionId checklist_remarks), not in the answers. Read only.
 */
function remarksOf(details: Row | undefined, mediaKey: string, u: Row, index: number): string {
  const units: Row[] = details?.[mediaKey]?.data?.units ?? [];
  const fu = units.find((x: Row) => x?.id && x.id === u.fieldKey) ?? units[index];
  const hit = (fu?.checklist ?? []).find((c: Row) => c?.questionId === 'checklist_remarks');
  return typeof hit?.value === 'string' ? hit.value.trim() : '';
}

export async function presentBoards(rawItems: Row[], details?: Row) {
  const items = (rawItems ?? []).filter((m: Row) => m.mediaKey && (m.units ?? []).length);
  if (!items.length) return [];
  const all = unitsOf(items);
  const reviews = all.flatMap(({ u }) => u.reviews ?? []);
  const photos = all.flatMap(({ u }) => u.photos ?? []);
  const names = await nameMap([...reviews.map((r: Row) => r.reviewer), ...reviews.map((r: Row) => r.override?.by), ...all.flatMap(({ u }) => (u.versions ?? []).map((v: Row) => v.submittedBy)), ...photos.map((p: Row) => p.uploadedBy)]);
  const roles = await roleMap(photos.map((p: Row) => p.uploadedBy));
  const presented = new Map(await Promise.all(photos.map(async (p: Row) => [String(p._id), await presentPhoto(p, names, { withHistory: true, roles })] as const)));
  const voice = async (f: Row) => (f?.key ? ((await link(f))?.url ?? null) : null);
  const answers = (l: Row[]) => (l ?? []).map((a: Row) => ({ key: a.questionId, questionId: a.questionId, question: a.question, answer: a.answer }));
  return Promise.all(items.map(async (m: Row) => ({
    key: m.mediaKey, name: m.name ?? m.mediaType ?? m.mediaKey, mediaType: m.mediaType ?? null, sideType: m.sideType ?? null, quantity: m.quantity ?? m.units?.length ?? 1, sided: m.sideType ?? null, condition: m.condition ?? null, position: m.position ?? null,
    // 2026-12-26: the board's text note from the phone.
    notes: m.notes ?? '',
    units: await Promise.all((m.units ?? []).map(async (u: Row, ui: number) => ({
      key: u.unitId, unitId: u.unitId, fieldKey: u.fieldKey ?? null, unitNo: u.unitNo, status: u.status, currentVersion: u.currentVersion ?? 0, approvedAt: u.approvedAt ?? null, installationType: u.installationType ?? null,
      measurement: u.measurement ?? null, answers: answers(u.answers), notes: u.notes ?? '', remarks: remarksOf(details, m.mediaKey, u, ui),
      photos: (u.photos ?? []).map((p: Row) => presented.get(String(p._id))).filter(Boolean),
      reworks: (u.reworks ?? []).map((rw: Row) => ({ reworkId: rw.reworkId, sourceVersion: rw.sourceVersion, stage: rw.stage, status: rw.status, requestedAt: rw.requestedAt ?? null, resolvedInVersion: rw.resolvedInVersion ?? null, items: (rw.items ?? []).map((i: Row) => ({ kind: i.kind, ref: i.photoId ? String(i.photoId) : null, category: i.category ?? null, field: i.field ?? null, reason: i.reason })) })),
      versions: await Promise.all((u.versions ?? []).map(async (v: Row, i: number, list: Row[]) => {
        const before = new Set((list[i - 1]?.photoIds ?? []).map(String));
        return {
          version: v.version, shopVersion: v.shopVersion ?? null, submittedBy: v.submittedBy ? (names.get(String(v.submittedBy)) ?? null) : null, submittedAt: v.submittedAt ?? null,
          installationType: v.installationType ?? null, photos: (v.photoIds ?? []).map(String), changedFields: v.changedFields ?? [],
          changed: { photos: i ? (v.photoIds ?? []).map(String).filter((id: string) => !before.has(id)) : [], measurement: (v.changedFields ?? []).filter((f: string) => f.startsWith('measurement.')).map((f: string) => f.slice(12)) },
          measurement: v.measurement ?? null, answers: answers(v.answers),
          reviews: await Promise.all((u.reviews ?? []).filter((r: Row) => r.version === v.version).map(async (r: Row) => {
            const rw = r.reworkId ? (u.reworks ?? []).find((x: Row) => x.reworkId === r.reworkId) : null;
            return {
              stage: r.stage, stageLabel: STAGE_LABEL[r.stage as ReviewStage], decision: r.decision, reviewer: r.reviewer ? (names.get(String(r.reviewer)) ?? null) : null, reviewerRole: r.reviewerRole ?? null, decidedAt: r.decidedAt ?? null,
              comment: r.comment ?? '', rejectMode: r.rejectMode ?? null, reworkId: r.reworkId ?? null, revertReason: r.revertReason ?? null, voiceNoteUrl: await voice(r.voiceNote), override: r.override?.reason ? { reason: r.override.reason, by: names.get(String(r.override.by)) ?? null } : null,
              items: (rw?.items ?? []).map((it: Row) => ({ kind: it.kind, ref: it.photoId ? String(it.photoId) : null, category: it.category ?? null, categoryLabel: it.category ? (CATEGORY_LABEL[it.category as keyof typeof CATEGORY_LABEL] ?? it.category) : null, field: it.field ?? null, reason: it.reason, fixedInVersion: rw?.resolvedInVersion ?? null })),
            };
          })),
        };
      })),
    }))),
  })));
}

/** The units of a shop for the review screens, moving an older record on the fly (read only). */
export const presentShopUnits = async (sub: Row) => {
  if (!hasUnits(sub)) return [];
  // boardDetails is select:false: read it on its own for the remarks (never sent to the web as is).
  const d = await RecceSubmission.findById(sub._id).select({ boardDetails: 1 }).lean<Row>().catch(() => null);
  return presentBoards(itemsOf(sub), d?.boardDetails ?? undefined);
};

/** Shop review (Recce Tracking): the voice note on my own stage's send-back / rejection of that version (multipart: file, versionNo). */
export const reviewVoiceBody = z.object({ versionNo: z.coerce.number().int().min(1) });
export async function addReviewVoiceNote(actor: Actor, id: string, body: z.infer<typeof reviewVoiceBody>, file: UploadedFile | undefined) {
  const stage = stageOf(actor.role);
  if (!stage) throw AppError.forbidden('Only Client Servicing or Recce Operations can add a review voice note');
  if (!file) throw AppError.badRequest('Attach the voice note file');
  const sub = await RecceSubmission.findById(id).select('project site reviews').lean<Row>().exec();
  if (!sub) throw AppError.notFound('Submission not found');
  await assertCanSeeProject(actor, sub.project);
  const ri = (sub.reviews ?? []).findIndex((r: Row) => r.versionNo === body.versionNo && r.stage === stage);
  const review = ri >= 0 ? sub.reviews[ri] : null;
  if (!review || String(review.reviewer) !== actor.id || !['REJECTED', 'REWORK'].includes(review.decision)) throw AppError.conflict(`Add a voice note only to your own ${STAGE_LABEL[stage]} rejection`);
  if (review.voiceNote?.key) throw AppError.conflict('A voice note is already attached to this decision');
  const [project, site] = await Promise.all([Project.findById(sub.project).select('code client clientDetails').lean(), Site.findById(sub.site).select('siteCode').lean()]);
  const stored = await storeEmbeddedFile({
    category: 'RECCE_REVIEW_VOICE_NOTE', clientName: (project ? await clientNameFor(project) : null) ?? 'Client', folderKey: `${project?.code ?? 'project'}_${site?.siteCode ?? 'shop'}`,
    file, actor, workflowAuthorized: true, owner: { entity: 'RecceSubmission', id: sub._id },
  });
  const path = `reviews.${ri}.voiceNote`;
  const r = await RecceSubmission.updateOne({ _id: sub._id, [`${path}.key`]: { $exists: false }, [`reviews.${ri}.versionNo`]: body.versionNo, [`reviews.${ri}.stage`]: stage }, { $set: { [path]: stored } });
  if (!r.modifiedCount) {
    await discardStoredFiles([stored]);
    throw AppError.conflict('The shop changed. Reload and try again.');
  }
  await logEvent(actor, { submission: sub._id, project: sub.project, site: sub.site, type: 'VOICE_NOTE_ADDED', version: body.versionNo });
  return { attached: true };
}

/**
 * The vendor's read-only history of every physical unit (`GET /recce/shops/:siteId/unit-versions`). Nothing is created or derived from
 * the draft: each version is the immutable unit version already stored (photo ids of THAT version, measurement snapshot, reviews of THAT
 * version). The shop version is shown only as `shopVersion` and is independent of the unit version.
 */
export async function unitVersionHistory(submissionId: Types.ObjectId | string) {
  const sub = await RecceSubmission.findById(submissionId).select('mediaItems currentVersion').lean<Row>();
  if (!sub) return { shopVersion: 0, units: [] };
  const boards = await presentBoards(sub.mediaItems ?? []);
  const units = boards.flatMap((b: Row) => b.units.map((u: Row) => {
    const byId = new Map<string, Row>((u.photos ?? []).map((p: Row) => [String(p.id), p]));
    const slim = (id: string) => { const p = byId.get(id); return p ? { id: p.id, category: p.category, angleNo: p.angleNo, state: p.state, url: p.url, editedUrl: p.editedUrl, hasEdited: p.hasEdited, replaces: p.replaces, supersededBy: p.supersededBy, capturedAt: p.capturedAt } : null; };
    return {
      mediaKey: b.key, boardName: b.name, mediaType: b.mediaType, unitId: u.unitId, unitNo: u.unitNo ?? null, status: u.status, currentVersion: u.currentVersion ?? 0,
      versions: (u.versions ?? []).map((v: Row) => ({
        version: v.version, current: v.version === u.currentVersion, shopVersion: v.shopVersion ?? null, submittedAt: v.submittedAt, submittedBy: v.submittedBy, installationType: v.installationType, measurement: v.measurement,
        photos: (v.photos ?? []).map(slim).filter(Boolean),
        reviews: (v.reviews ?? []).map((r: Row) => ({ stage: r.stage, stageLabel: r.stageLabel, decision: r.decision, reviewer: r.reviewer, reviewerRole: r.reviewerRole ?? null, decidedAt: r.decidedAt, comment: r.comment, reworkId: r.reworkId, items: r.items })),
      })),
      reworks: u.reworks,
    };
  }));
  return { shopVersion: sub.currentVersion ?? 0, units };
}


export const correctionMeasurementBody = z.object({ unitKey: z.string().min(1).max(40), width: z.number().positive().max(10000).optional(), height: z.number().positive().max(10000).optional(), unit: z.enum(['FT', 'IN', 'M', 'CM', 'MM']).optional() }).strict();

/**
 * Saves the corrected measurement of ONE unit whose OPEN rework asked for it (width / height / both) while the shop is under review.
 * Only the fields the reviewer named may change; nothing else of the unit or shop is written. Stored as the unit's correctionDraft and
 * becomes the next unit version on Send. One compare-and-set on `rev`.
 */
export async function saveCorrectionMeasurement(actor: Actor, submissionId: Types.ObjectId | string, body: z.infer<typeof correctionMeasurementBody>) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sub = await RecceSubmission.findById(submissionId).lean<Row>().exec();
    if (!sub) throw AppError.notFound('Shop not found');
    const target = correctionScope(sub)?.targets.find((t) => t.unitKey === body.unitKey && t.fields.length);
    if (!target) throw AppError.conflict('This board has no open measurement correction. Reload the shop.');
    const allowed = new Set(target.fields.flatMap((f) => (f.field === 'both' ? ['width', 'height', 'unit'] : [f.field])));
    const asked = (['width', 'height', 'unit'] as const).filter((k) => body[k] !== undefined);
    if (!asked.length) throw AppError.badRequest('Give the corrected measurement');
    const extra = asked.filter((k) => !allowed.has(k));
    if (extra.length) throw AppError.forbidden(`Only ${[...allowed].join(', ')} may be corrected for this board`);
    const items = itemsOf(sub);
    const found = unitsOf(items).find(({ m, u }) => m.mediaKey === target.mediaKey && u.unitId === target.unitId);
    if (!found) throw AppError.conflict('Board not found. Reload the shop.');
    const base = found.u.correctionDraft?.measurement ?? found.u.measurement ?? {};
    found.u.correctionDraft = { measurement: { width: base.width, height: base.height, unit: base.unit ?? 'FT', ...Object.fromEntries(asked.map((k) => [k, body[k]])) }, savedAt: new Date(), savedBy: new Types.ObjectId(actor.id) };
    const r = await RecceSubmission.updateOne({ _id: sub._id, rev: sub.rev, status: { $in: SCOPE_STATUSES as never } }, { $set: { mediaItems: items }, $inc: { rev: 1 } }, { runValidators: false, strict: false });
    if (r.modifiedCount) return found.u.correctionDraft;
  }
  throw AppError.conflict('The shop was changed at the same time. Reload and try again.');
}
