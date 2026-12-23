import { afterEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { roadDisabledReason, roadRouteOn } from '../src/modules/project-lifecycle/road-route.state';

const saved = { mode: env.TRACKING_ROAD_ROUTE, key: env.GOOGLE_MAPS_API_KEY };
afterEach(() => { (env as any).TRACKING_ROAD_ROUTE = saved.mode; (env as any).GOOGLE_MAPS_API_KEY = saved.key; });

describe('road route disabled reason (no secret in the answer)', () => {
  it('OFF -> PROVIDER_OFF', () => {
    (env as any).TRACKING_ROAD_ROUTE = 'OFF';
    expect(roadRouteOn()).toBe(false); expect(roadDisabledReason()).toBe('PROVIDER_OFF');
  });
  it('GOOGLE without key -> API_KEY_MISSING', () => {
    (env as any).TRACKING_ROAD_ROUTE = 'GOOGLE'; (env as any).GOOGLE_MAPS_API_KEY = '';
    expect(roadDisabledReason()).toBe('API_KEY_MISSING');
  });
  it('GOOGLE with key / MOCK -> null, never the key', () => {
    (env as any).TRACKING_ROAD_ROUTE = 'GOOGLE'; (env as any).GOOGLE_MAPS_API_KEY = 'test-key-not-real';
    expect(roadDisabledReason()).toBeNull();
    (env as any).TRACKING_ROAD_ROUTE = 'MOCK'; expect(roadDisabledReason()).toBeNull();
  });
});
