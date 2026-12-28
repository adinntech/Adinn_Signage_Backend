import { describe, expect, it } from 'vitest';

// The BOM feed reads boards as a service, not as a person. It must see every project: Operations-style access narrows to the
// projects assigned to one person, which made every project "not found" for BOM sync (2026-12-23).
describe('BOM feed reader', () => {
  it('is not narrowed to assigned projects', async () => {
    const { feedReader } = await import('../src/modules/bom-link/bomLink.feed');
    const { trackingProjectFilter } = await import('../src/modules/recce-review/recceReview.approval');
    const { isScoped } = await import('../src/common/project-access');
    expect(isScoped(feedReader.role)).toBe(false);
    expect(await trackingProjectFilter(feedReader)).toEqual({ deletedAt: null });
  });
});
