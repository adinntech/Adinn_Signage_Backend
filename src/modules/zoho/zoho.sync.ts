import { env } from '../../config/env';
import { zohoAccessInfo, zohoGet } from './zoho.client';
import type { ZohoContact } from './zoho.mapper';
import { saveCustomerDetail, saveCustomerList } from './zoho.store';
import { runVendorSync, vendorSyncState } from './zoho.vendors';
import { ZohoCustomer } from './zohoCustomer.model';
import { ZohoVendorCity } from './zohoVendorCity.model';

/**
 * Fills and refreshes the database copy of Zoho: every customer (ZohoCustomer) and every vendor (ZohoVendorCity, see zoho.vendors).
 * It only ever runs while ZOHO_API_ENABLED=true. Each run reads the lists (200 contacts per call, saved at once) and then, paced to
 * stay under Zoho's 100 calls a minute, the full details of contacts not read yet or not read for a week.
 */
const DETAIL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PACE_MS = 650;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Progress = { running: boolean; listed: number; done: number; total: number; startedAt: number; finishedAt: number; error?: string };
const customers: Progress = { running: false, listed: 0, done: 0, total: 0, startedAt: 0, finishedAt: 0 };
const run = { running: false, startedAt: 0, finishedAt: 0 };

async function runCustomerSync() {
  // Customers of Zoho CRM (ZOHO_PRODUCT=crm) are not copied: only Zoho Books contacts are.
  if (env.ZOHO_PRODUCT !== 'books') return;
  Object.assign(customers, { running: true, listed: 0, done: 0, total: 0, startedAt: Date.now(), finishedAt: 0 });
  delete customers.error;
  try {
    for (let page = 1; page <= 200; page++) {
      const r = await zohoGet<{ contacts?: ZohoContact[]; page_context?: { has_more_page?: boolean } }>('/contacts', { contact_type: 'customer', per_page: 200, page });
      customers.listed += await saveCustomerList(r.contacts ?? []);
      if (!r.page_context?.has_more_page) break;
    }
    // Active customers first (they are the ones searched), never-read before oldest-read.
    const todo = await ZohoCustomer.find({ $or: [{ detailAt: null }, { detailAt: { $lt: new Date(Date.now() - DETAIL_TTL_MS) } }] }).sort({ zohoStatus: 1, detailAt: 1 }).select('zohoContactId').lean();
    customers.total = todo.length;
    for (const t of todo) {
      try {
        const r = await zohoGet<{ contact: ZohoContact }>(`/contacts/${encodeURIComponent(t.zohoContactId)}`);
        await saveCustomerDetail(r.contact);
      } catch (e) {
        // Zoho refused (too many calls): wait a little and go on; the customer is read again on the next run.
        if (/429|too many|rate/i.test((e as Error).message)) await sleep(15_000);
      }
      customers.done += 1;
      await sleep(PACE_MS);
    }
  } catch (e) {
    customers.error = (e as Error).message.slice(0, 200);
  } finally {
    customers.running = false;
    customers.finishedAt = Date.now();
  }
}

/** Customers, then vendors (one after the other, so together they stay under Zoho's call limit). Does nothing while Zoho is switched off. */
export async function runZohoSync() {
  if (!env.zohoEnabled || run.running) return;
  run.running = true;
  run.startedAt = Date.now();
  try {
    await runCustomerSync();
    await runVendorSync();
  } finally {
    run.running = false;
    run.finishedAt = Date.now();
  }
}

/** Starts a sync now (admin button); returns at once, the sync goes on in the background. */
export function startZohoSync() {
  if (env.zohoEnabled && !run.running) void runZohoSync();
  return { started: env.zohoEnabled, running: run.running, disabled: !env.zohoEnabled };
}

/** Server start: with the switch on, a first sync after 30 seconds and then every ZOHO_SYNC_INTERVAL_MINUTES. With it off, nothing is scheduled. */
export function startZohoAutoSync() {
  if (!env.zohoEnabled) {
    console.log(`Zoho: ${env.zohoApiOn ? 'switched on but the keys are missing' : 'switched off (ZOHO_API_ENABLED=false)'}; no call is made to Zoho, saved data is used`);
    return;
  }
  console.log(`Zoho: switched on, syncing customers and vendors into the database every ${env.zohoSyncMs / 60_000} minutes`);
  setTimeout(() => void runZohoSync(), 30_000).unref();
  setInterval(() => void runZohoSync(), env.zohoSyncMs).unref();
}

/** Whose Zoho login is in use is asked from Zoho, so it is kept for a few minutes instead of being asked on every screen refresh. */
const ACCESS_TTL_MS = 10 * 60 * 1000;
let accessCache: { at: number; value: Awaited<ReturnType<typeof readAccess>> } | null = null;
const readAccess = () => Promise.all([zohoAccessInfo('default'), zohoAccessInfo('projectcode')]);

/**
 * The Zoho status screen: is the switch on, how much is saved in the database, how the sync is doing and (with `access`) which
 * Zoho login and user the calls run as. Without `access` and with the switch off this makes no call to Zoho.
 */
export async function zohoStatus(opts: { access?: boolean } = {}) {
  const detailed = new Date(1000);
  const [cTotal, cActive, cDetailed, vTotal, vSignage, vDetailed, lastC, lastV] = await Promise.all([
    ZohoCustomer.estimatedDocumentCount(),
    ZohoCustomer.countDocuments({ zohoStatus: 'active' }),
    ZohoCustomer.countDocuments({ detailAt: { $ne: null } }),
    ZohoVendorCity.estimatedDocumentCount(),
    ZohoVendorCity.countDocuments({ contactCode: new RegExp('^\\s*' + env.ZOHO_VENDOR_CONTACT_CODE.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i') }),
    ZohoVendorCity.countDocuments({ checkedAt: { $gt: detailed } }),
    ZohoCustomer.findOne().sort({ listedAt: -1 }).select('listedAt').lean(),
    ZohoVendorCity.findOne({ listedAt: { $ne: null } }).sort({ listedAt: -1 }).select('listedAt').lean(),
  ]);
  let access: Awaited<ReturnType<typeof readAccess>> | null = null;
  if (opts.access && env.zohoEnabled) {
    if (!accessCache || Date.now() - accessCache.at > ACCESS_TTL_MS) accessCache = { at: Date.now(), value: await readAccess() };
    access = accessCache.value;
  }
  const v = vendorSyncState();
  return {
    switch: {
      ZOHO_API_ENABLED: env.zohoApiOn,
      keysConfigured: env.zohoConfigured,
      /** True only when the switch is on AND the keys are there: this is the only state in which Zoho is called. */
      zohoIsCalled: env.zohoEnabled,
      dataComesFrom: env.zohoEnabled ? 'Zoho (live) and the database copy' : 'the database copy only',
      product: env.ZOHO_PRODUCT,
    },
    saved: {
      customers: { total: cTotal, active: cActive, withFullDetails: cDetailed, lastListedAt: lastC?.listedAt ?? null },
      vendors: { total: vTotal, signage: vSignage, withFullDetails: vDetailed, lastListedAt: lastV?.listedAt ?? null },
    },
    sync: {
      intervalMinutes: env.zohoSyncMs / 60_000,
      running: run.running || customers.running || v.running,
      customers: { running: customers.running, listed: customers.listed, detailsDone: customers.done, detailsTotal: customers.total, finishedAt: customers.finishedAt || null, error: customers.error ?? null },
      vendors: { running: v.running, detailsDone: v.done, detailsTotal: v.total, signageLeft: v.signageLeft, error: v.error ?? null },
    },
    access,
  };
}
