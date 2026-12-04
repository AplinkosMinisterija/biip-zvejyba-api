'use strict';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { ServiceBroker } from 'moleculer';
import request from 'supertest';
import { ApiHelper, serviceBrokerConfig } from '../../helpers/api';

// `weight_events.fishing_id` is nullable and has no foreign key, so a catch row
// can point at no fishing at all, or at an id that no longer resolves. The
// public UETK aggregate populates `fishing` and must skip such rows instead of
// failing the whole request.

const broker = new ServiceBroker(serviceBrokerConfig);
const apiHelper = new ApiHelper(broker);
const apiService = apiHelper.initializeServices();

const coords = { x: 21.13, y: 55.71 };
let fishId: number;
let orphanEventId: number;

const rawQuery = (sql: string, bindings: any[] = []) =>
  (broker.getLocalService('weightEvents') as any).rawQuery(null, sql, bindings);

const fetchStats = async () => {
  await broker.cacher?.clean();
  const res = await request(apiService.server)
    .get('/zvejyba/api/public/uetk/statistics')
    .query({ fish: String(fishId) })
    .expect(200);
  return res.body;
};

const total = (body: any): number =>
  Object.values(body || {}).reduce(
    (sum: number, entry: any) => sum + (Number(entry?.count) || 0),
    0,
  ) as number;

beforeAll(async () => {
  await broker.start();
  await apiHelper.setup();

  const meta = apiHelper.meta(apiHelper.ownerA, apiHelper.tenantA.tenant.id);
  const toolTypes: any[] = await broker.call('toolTypes.find');
  const sealNr = `S-WEO-${Math.floor(Math.random() * 100_000)}`;
  await broker.call(
    'tools.create',
    { sealNr, toolType: toolTypes[0].id, data: { eyeSize: 60, netLength: 30 } },
    { meta },
  );
  await broker.call('fishings.startFishing', { type: 'ESTUARY', coordinates: coords }, { meta });
  const fishTypes: any[] = await broker.call('fishTypes.find');
  fishId = fishTypes[0].id;
  await broker.call(
    'weightEvents.createWeightEvent',
    { coordinates: coords, data: { [fishId]: 4 } },
    { meta },
  );
  const orphan: any = await broker.call(
    'weightEvents.createWeightEvent',
    { coordinates: coords, data: { [fishId]: 7 } },
    { meta },
  );
  orphanEventId = orphan.id;
});
afterAll(() => broker.stop());

describe('weightEvents.getStatisticsForUETK — catch rows without a resolvable fishing', () => {
  let baseline: number;

  it('counts both catches while their fishing resolves', async () => {
    baseline = total(await fetchStats());
    expect(baseline).toBeGreaterThanOrEqual(11);
  });

  it('skips a catch whose fishing_id is NULL', async () => {
    await rawQuery('UPDATE weight_events SET fishing_id = NULL WHERE id = ?', [orphanEventId]);
    expect(total(await fetchStats())).toBe(baseline - 7);
  });

  it('skips a catch whose fishing no longer exists', async () => {
    await rawQuery(
      'UPDATE weight_events SET fishing_id = (SELECT COALESCE(MAX(id), 0) + 1000 FROM fishings) WHERE id = ?',
      [orphanEventId],
    );
    expect(total(await fetchStats())).toBe(baseline - 7);
  });
});
