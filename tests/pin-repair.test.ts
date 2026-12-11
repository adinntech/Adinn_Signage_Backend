import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { clusterShops } from '../src/modules/costing/costing.cluster';

// The map service is faked: a pin further than 15 km from the shop's pincode centre is "wrong", and the lookup answers the nearest area.
const centre: Record<string, { lat: number; lng: number }> = { '621719': { lat: 11.3384, lng: 79.2338 }, '621803': { lat: 11.2663, lng: 79.4029 } };
vi.mock('../src/modules/allocation/allocation.maps', async (orig) => ({
  ...(await orig<object>()),
  pinLooksWrong: async (q: { pincode?: string }, p: { lat: number; lng: number }) => {
    const c = centre[q.pincode ?? ''];
    return !!c && Math.hypot((p.lat - c.lat) * 111, (p.lng - c.lng) * 108) > 15;
  },
  geocode: async (q: { pincode?: string }) => (centre[q.pincode ?? ''] ? { ...centre[q.pincode ?? '']!, quality: 'PINCODE' } : null),
}));

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

describe('wrong pins are repaired before grouping', () => {
  it('moves a pin that lies far outside its pincode to the nearest area, keeps good and typed pins, and Ariyalur stays one set of 3', async () => {
    const { Site } = await import('../src/modules/sites/site.model');
    const { repairWrongPins } = await import('../src/modules/allocation/allocation.pins');
    const proj = new mongoose.Types.ObjectId();
    let n = 0;
    const mk = (dealerName: string, pincode: string, lat: number, lng: number, geoQuality: string) => ({ project: proj, siteCode: `T${++n}`, seq: n, dealerName, pincode, district: 'Ariyalur', lat, lng, geoQuality, deletedAt: null });
    const made = await Site.collection.insertMany([
      mk('Palanivel', '621803', 11.2696, 79.3866, 'ADDRESS'),
      mk('Kumaran', '621719', 12.0064, 79.855, 'ADDRESS'), // near Puducherry: wrong
      mk('Yashika', '621803', 11.3125, 79.4393, 'AREA'),
      mk('Typed by hand', '621719', 12.5, 79.9, 'MANUAL'), // far on purpose, trusted
    ] as never);
    void made;
    const sites = await Site.find({ project: proj }).lean();
    const res = await repairWrongPins(sites as never);
    expect(res).toEqual({ fixed: 1, cleared: 0 });
    const kumaran = sites.find((s) => s.dealerName === 'Kumaran')!;
    expect(kumaran.lat).toBeCloseTo(11.3384, 3);
    expect((await Site.findById(kumaran._id).lean())?.lat).toBeCloseTo(11.3384, 3);
    expect((await Site.findOne({ project: proj, dealerName: 'Typed by hand' }).lean())?.lat).toBe(12.5);
    const shops = sites.filter((s) => s.dealerName !== 'Typed by hand').map((s) => ({ id: String(s._id), district: 'Ariyalur', lat: s.lat as number, lng: s.lng as number, pincode: s.pincode }));
    const sets = clusterShops(shops, { lat: 9.9949, lng: 78.0395 });
    expect(sets).toHaveLength(1);
    expect(sets[0]!.shops).toHaveLength(3);
  });
});
