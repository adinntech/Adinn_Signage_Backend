/*
 * Phase 6: tracking configuration versions. The numbers the phone runs and the server judges by are fixed per session at Start
 * (`ProjectWorkSession.trackingConfigVersion` + `trackingConfig` snapshot), so a later setting change never re-labels history.
 *
 *  v1 (historical): 10-minute INTERVAL windows, or MOTION with 50 m movement and 25 m stationary radius.
 *  v2: MOTION, 25 m movement, 25 m radius, 10 m departure margin, 20 s stationary samples, 10-minute stay updates.
 *  v3 (approved 2026-12-28 scope): MOTION, GPS reading every 10 s while moving (a request, not a guarantee: Android may deliver less
 *      often), business movement evaluated every 30 s on its own schedule, 25 m movement threshold, the existing 10 m departure margin,
 *      25 m stationary radius, raw stationary reading every 30 s, stationary re-evaluation every 2 min, heartbeat every 5 min in every
 *      state. Gaps: no reading and no heartbeat for `gapMinutes` = an explicit route gap.
 *  v4: MOTION, GPS reading every 10 s moving AND stationary, every reading judged on its own (no 30 s window), movement beyond exactly
 *      25 m (no extra margin; a second reading must still confirm it and a reading's own accuracy is still respected). Raw stationary
 *      readings stay encrypted on the phone and are uploaded in batches after the stop; checkpoints, 2-minute STAY_UPDATE, 2-minute
 *      re-evaluation, heartbeat and gap rules as in v3.
 */

export type TrackingConfigVersion = 1 | 2 | 3 | 4;

export type TrackingConfig = {
  version: TrackingConfigVersion;
  movingGpsIntervalS: number | null;
  movementEvaluationS: number | null;
  movementThresholdM: number;
  departureMarginM: number;
  stationaryRadiusM: number;
  stationarySampleS: number | null;
  stationaryReevaluationS: number | null;
  heartbeatS: number;
  heartbeatAllStates: boolean;
  /** No accepted reading AND no heartbeat for longer than this = a route gap (route is never drawn across it). */
  gapMinutes: number;
};

const CONFIGS: Record<TrackingConfigVersion, TrackingConfig> = {
  1: { version: 1, movingGpsIntervalS: null, movementEvaluationS: null, movementThresholdM: 50, departureMarginM: 0, stationaryRadiusM: 50, stationarySampleS: null, stationaryReevaluationS: null, heartbeatS: 300, heartbeatAllStates: false, gapMinutes: 30 },
  2: { version: 2, movingGpsIntervalS: 30, movementEvaluationS: 30, movementThresholdM: 25, departureMarginM: 10, stationaryRadiusM: 25, stationarySampleS: 20, stationaryReevaluationS: 600, heartbeatS: 300, heartbeatAllStates: false, gapMinutes: 30 },
  3: { version: 3, movingGpsIntervalS: 10, movementEvaluationS: 30, movementThresholdM: 25, departureMarginM: 10, stationaryRadiusM: 25, stationarySampleS: 30, stationaryReevaluationS: 120, heartbeatS: 300, heartbeatAllStates: true, gapMinutes: 5 },
  4: { version: 4, movingGpsIntervalS: 10, movementEvaluationS: 10, movementThresholdM: 25, departureMarginM: 0, stationaryRadiusM: 25, stationarySampleS: 10, stationaryReevaluationS: 120, heartbeatS: 300, heartbeatAllStates: true, gapMinutes: 5 },
};

export function trackingConfigOf(version: number | null | undefined): TrackingConfig {
  const v = version === 4 ? 4 : version === 3 ? 3 : version === 2 ? 2 : 1;
  return CONFIGS[v];
}

/** Gap limit used by the route analysis of a session (older sessions keep their 30 minutes). */
export function gapMsFor(s: { trackingConfigVersion?: number | null }) {
  return trackingConfigOf(s.trackingConfigVersion).gapMinutes * 60_000;
}
