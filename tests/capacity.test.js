import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyPage, GENESIS } from '../src/ledger/chain.js';
import { enroll, GATEWAY, http, setup, signer, SITE, submit, TIME, yard } from './support.js';

const SOUTH = 'south-field';
const PUMP_TWO = 'pump-2';
const SHORT_FRESH = { pressureMinKpa: 100, flowMaxLpm: 500, freshnessMs: 1000 };

test('site share caps new held frames; blocked originals are retryable and leave no receipt or position', (t) => {
  const { credentials, service } = setup(t);
  service.setSiteCapacity(SITE, { pendingLimit: 2 });

  const blocked = credentials.frame(4);
  const batch = submit(service, credentials.frame(2), credentials.frame(3), blocked);
  assert.deepEqual(batch.map((row) => row.outcome),
    ['accepted', 'accepted', 'capacity-backpressure']);
  assert.equal(batch[0].receipt.state, 'held');
  assert.equal(batch[1].receipt.state, 'held');
  assert.equal(batch[2].retryable, true);
  assert.equal(Object.hasOwn(batch[2], 'receipt'), false);
  assert.equal(batch[2].capacity.reason, 'site-pending-limit');
  assert.deepEqual(batch[2].capacity.site, { pending: 2, limit: 2 });

  assert.throws(() => service.receipt(GATEWAY, 1, 4), { code: 'not_found' });
  const progress = service.progress(GATEWAY);
  assert.deepEqual(progress.held.map((row) => row.sequence), [2, 3]);
  assert.equal(progress.capacity.sitePendingLimit, 2);
  assert.equal(progress.capacity.sitePending, 2);
  assert.equal(progress.backpressure.count, 1);
  assert.equal(progress.backpressure.recent[0].sequence, 4);

  // The identical original is still blocked while the share stays full.
  const retryBlocked = submit(service, blocked)[0];
  assert.equal(retryBlocked.outcome, 'capacity-backpressure');
  assert.equal(service.siteCapacity(SITE).pending, 2);

  // Gap filling drains the staged prefix and releases the occupancy.
  const filled = submit(service, credentials.frame(1))[0];
  assert.equal(filled.outcome, 'accepted');
  assert.equal(filled.receipt.state, 'applied');
  assert.deepEqual(service.progress(GATEWAY).held.map((row) => row.sequence), []);
  assert.equal(service.siteCapacity(SITE).pending, 0);

  // The blocked original, resent unchanged, now completes as the frontier.
  const retried = submit(service, blocked)[0];
  assert.equal(retried.outcome, 'accepted');
  assert.equal(retried.receipt.state, 'applied');
  const receipt = service.receipt(GATEWAY, 1, 4);
  assert.equal(receipt.digest, service.gatewayBackpressure(GATEWAY, { limit: 10 }).entries[0].digest);

  const kinds = service.audit({ after: 0, limit: 200 }).entries.map((entry) => entry.kind);
  assert.ok(kinds.includes('frame-backpressured'));
  assert.ok(kinds.includes('site-capacity-changed'));

  // The new audit kinds with nested capacity snapshots keep the hash chain valid.
  const page = service.audit({ after: 0, limit: 200 });
  assert.doesNotThrow(() => verifyPage(page, { position: 0, digest: GENESIS }));
});

test('a blocked frame does not stop the rest of the batch; later gap frames still process and release space', (t) => {
  const { credentials, service } = setup(t);
  service.setSiteCapacity(SITE, { pendingLimit: 1 });

  const blockedTail = credentials.frame(3);
  const results = submit(service, credentials.frame(2), blockedTail, credentials.frame(1));
  assert.deepEqual(results.map((row) => row.outcome),
    ['accepted', 'capacity-backpressure', 'accepted']);
  // frame(2) was staged against the one slot, then the batch's own frontier
  // frame(1) drained it (and itself) before the batch returned its receipts.
  assert.equal(results[0].receipt.state, 'applied');
  assert.equal(results[2].receipt.state, 'applied');

  const progress = service.progress(GATEWAY);
  assert.equal(progress.contiguous, 2);
  assert.deepEqual(progress.held.map((row) => row.sequence), []);
  assert.throws(() => service.receipt(GATEWAY, 1, 3), { code: 'not_found' });

  const released = submit(service, blockedTail)[0];
  assert.equal(released.outcome, 'accepted');
  assert.equal(released.receipt.state, 'applied');
  assert.equal(service.progress(GATEWAY).contiguous, 3);
});

test('station total and site isolation throttle the busy site while another site timely alarm is admitted', (t) => {
  const { credentials, service } = setup(t);
  service.configureCapacity({ globalPendingLimit: 4, sitePendingLimit: 8 });
  service.setSiteCapacity(SITE, { pendingLimit: 8 });

  // North-field floods four out-of-order frames; the station total is four.
  const flood = [3, 4, 5, 6].map((sequence) => credentials.frame(sequence));
  const flooded = submit(service, ...flood);
  assert.deepEqual(flooded.map((row) => row.outcome),
    ['accepted', 'accepted', 'accepted', 'accepted']);
  assert.deepEqual(flooded.map((row) => row.receipt.state), ['held', 'held', 'held', 'held']);

  const blockedSeven = credentials.frame(7);
  const blocked = submit(service, blockedSeven)[0];
  assert.equal(blocked.outcome, 'capacity-backpressure');
  assert.equal(blocked.capacity.reason, 'station-pending-limit');
  assert.deepEqual(blocked.capacity.station, { pending: 4, limit: 4 });

  // A valid signature from an unregistered source has no authority and cannot
  // reserve any site share or station slot.
  const forged = signer().frame(99);
  assert.equal(submit(service, forged)[0].outcome, 'denied');
  assert.equal(service.capacityOverview().usage.stationPending, 4);
  assert.equal(service.progress(GATEWAY).backpressure.count, 1);

  // The other authenticated site sends its next contiguous frame carrying a
  // fresh low-pressure alarm: it settles immediately and is not charged.
  service.createSite(SOUTH, { pressureMinKpa: 100, flowMaxLpm: 500, freshnessMs: 3000 });
  const south = signer({ site: SOUTH, gateway: PUMP_TWO });
  enroll(service, south, { site: SOUTH, gateway: PUMP_TWO });
  const alarm = south.frame(1, { pressureKpa: 30 });
  const alarmResult = submit(service, alarm)[0];
  assert.equal(alarmResult.outcome, 'accepted');
  assert.equal(alarmResult.receipt.state, 'applied');
  const southStatus = service.status(SOUTH);
  assert.equal(southStatus.status, 'alert');
  assert.equal(southStatus.gateways[0].openIncidents[0].kind, 'low-pressure');
  assert.equal(southStatus.capacity.pending, 0);
  assert.equal(southStatus.capacity.globalPending, 4);

  // Filling north's gaps drains the whole run and releases the station pool.
  assert.equal(submit(service, credentials.frame(1))[0].receipt.state, 'applied');
  assert.equal(submit(service, credentials.frame(2))[0].receipt.state, 'applied');
  assert.equal(service.capacityOverview().usage.stationPending, 0);
  assert.equal(service.status(SITE).status, 'normal');

  const retried = submit(service, blockedSeven)[0];
  assert.equal(retried.outcome, 'accepted');
  assert.equal(retried.receipt.state, 'applied');
  assert.equal(service.progress(GATEWAY).contiguous, 7);
});

test('queries distinguish backpressure, staged frames, gaps and open alarms and locate resource limits vs no incoming', (t) => {
  const yardState = yard(t);
  const service = yardState.service;
  service.createSite(SITE, SHORT_FRESH);
  const credentials = signer();
  enroll(service, credentials);

  submit(service, credentials.frame(1, { pressureKpa: 40 }));
  yardState.setTime(TIME + 3000);
  const expired = service.status(SITE);
  assert.equal(expired.gateways[0].status, 'stale');
  assert.equal(expired.gateways[0].openIncidents.length, 1);
  assert.equal(expired.gateways[0].openIncidents[0].kind, 'low-pressure');

  service.setSiteCapacity(SITE, { pendingLimit: 0 });
  const blockedUpdate = credentials.frame(3, { pressureKpa: 30, observedAt: TIME + 2900 });
  const blockedResult = submit(service, blockedUpdate)[0];
  assert.equal(blockedResult.outcome, 'capacity-backpressure');

  const progress = service.progress(GATEWAY);
  assert.equal(progress.contiguous, 1);
  assert.deepEqual(progress.held, []);
  assert.equal(progress.backpressure.count, 1);
  assert.equal(progress.backpressure.recent[0].sequence, 3);
  assert.equal(progress.backpressure.recent[0].reason, 'site-pending-limit');
  assert.equal(progress.capacity.sitePendingLimit, 0);

  const status = service.status(SITE);
  assert.equal(status.capacity.pendingLimit, 0);
  assert.equal(status.backpressure.count, 1);
  assert.equal(status.gateways[0].backpressure.count, 1);
  assert.equal(status.gateways[0].openIncidents.length, 1);

  const page = service.gatewayBackpressure(GATEWAY, { after: 0, limit: 10 });
  assert.equal(page.entries[0].sequence, 3);
  assert.equal(page.entries[0].usage.siteLimit, 0);
  assert.equal(page.hasMore, false);

  // A second site that had one timely reading and then went silent has no
  // backpressure record: the operator can tell "resource limit" from "no
  // relevant incoming frames".
  service.createSite(SOUTH, SHORT_FRESH);
  const south = signer({ site: SOUTH, gateway: PUMP_TWO });
  enroll(service, south, { site: SOUTH, gateway: PUMP_TWO });
  submit(service, south.frame(1, { pressureKpa: 40, observedAt: TIME + 2900 }));
  yardState.setTime(TIME + 5000);

  const northView = service.siteCapacity(SITE);
  const northGateway = northView.gateways.find((row) => row.gateway === GATEWAY);
  assert.equal(northGateway.lastBlockedAt, TIME + 3000);
  assert.equal(northGateway.lastReceivedAt, TIME + 1000);
  assert.equal(northGateway.backpressure.count, 1);

  const southView = service.siteCapacity(SOUTH);
  const southGateway = southView.gateways.find((row) => row.gateway === PUMP_TWO);
  assert.equal(southGateway.backpressure.count, 0);
  assert.equal(southGateway.lastBlockedAt, null);
  assert.equal(southGateway.lastReceivedAt, TIME + 3000);
  assert.equal(service.progress(PUMP_TWO).backpressure.count, 0);
  assert.equal(service.status(SOUTH).gateways[0].openIncidents.length, 1);
});

test('rotation and revocation discard held frames, release occupancy and keep receipts queryable', (t) => {
  const { credentials, service } = setup(t);
  const second = signer({ gateway: PUMP_TWO });
  enroll(service, second, { gateway: PUMP_TWO });
  service.setSiteCapacity(SITE, { pendingLimit: 4 });

  const oldHeld = [credentials.frame(3, { pressureKpa: 20 }), credentials.frame(4)];
  assert.deepEqual(submit(service, ...oldHeld).map((row) => row.outcome), ['accepted', 'accepted']);
  assert.equal(service.siteCapacity(SITE).pending, 2);

  const rotatedKey = signer({ epoch: 2 });
  service.rotate(GATEWAY, { expectedEpoch: 1, publicKey: rotatedKey.publicKey });
  assert.equal(service.siteCapacity(SITE).pending, 0);
  assert.equal(service.receipt(GATEWAY, 1, 3).state, 'discarded');
  assert.equal(service.receipt(GATEWAY, 1, 3).reason, 'key-rotated');
  assert.equal(service.receipt(GATEWAY, 1, 4).reason, 'key-rotated');

  assert.equal(submit(service, rotatedKey.frame(1, { pressureKpa: 20 }))[0].receipt.state, 'applied');
  assert.equal(service.siteCapacity(SITE).pending, 0);

  const pumpTwoHeld = second.frame(2);
  assert.equal(submit(service, pumpTwoHeld)[0].receipt.state, 'held');
  assert.equal(service.siteCapacity(SITE).pending, 1);
  service.revoke(PUMP_TWO, { expectedEpoch: 1 });
  assert.equal(service.siteCapacity(SITE).pending, 0);
  assert.equal(service.receipt(PUMP_TWO, 1, 2).state, 'discarded');
  assert.equal(service.receipt(PUMP_TWO, 1, 2).reason, 'key-revoked');
  assert.equal(service.progress(PUMP_TWO).windowEnd, null);
  assert.equal(submit(service, pumpTwoHeld)[0].outcome, 'denied');

  const discardedEvents = service.audit({ after: 0, limit: 200 }).entries
    .filter((entry) => entry.kind === 'frame-discarded');
  assert.equal(discardedEvents.length, 3);
});

test('capacity limits and backpressure records survive process restart and blocked originals remain retryable', (t) => {
  const { yard, credentials } = setup(t);
  const service = yard.service;
  service.setSiteCapacity(SITE, { pendingLimit: 1 });

  const blocked = credentials.frame(3);
  const results = submit(service, credentials.frame(2), blocked);
  assert.deepEqual(results.map((row) => row.outcome), ['accepted', 'capacity-backpressure']);

  const recovered = yard.openAgain();
  assert.equal(recovered.siteCapacity(SITE).pendingLimit, 1);
  assert.equal(recovered.siteCapacity(SITE).pending, 1);
  assert.equal(recovered.receipt(GATEWAY, 1, 2).state, 'held');
  assert.throws(() => recovered.receipt(GATEWAY, 1, 3), { code: 'not_found' });
  const events = recovered.gatewayBackpressure(GATEWAY, { after: 0, limit: 10 });
  assert.equal(events.entries.length, 1);
  assert.equal(events.entries[0].sequence, 3);

  assert.equal(submit(recovered, blocked)[0].outcome, 'capacity-backpressure');
  submit(recovered, credentials.frame(1));
  const retried = submit(recovered, blocked)[0];
  assert.equal(retried.outcome, 'accepted');
  assert.equal(retried.receipt.state, 'applied');
  assert.equal(recovered.progress(GATEWAY).contiguous, 3);
});

test('capacity HTTP routes enforce the operator token and expose the same per-frame backpressure contract', async (t) => {
  const { credentials, service } = setup(t);
  const { request } = await http(t, service);

  assert.equal((await request('/v1/capacity', { authenticate: false })).status, 401);
  assert.equal((await request('/v1/capacity', {
    method: 'PUT', body: { globalPendingLimit: 9 }, authenticate: false,
  })).status, 401);
  const wrongToken = await request('/v1/capacity', { headers: { Authorization: 'Bearer wrong-token-value' } });
  assert.equal(wrongToken.status, 401);

  const overview = await request('/v1/capacity');
  assert.equal(overview.status, 200);
  assert.equal(overview.body.limits.globalPendingLimit, 512);
  assert.equal(overview.body.limits.sitePendingLimit, 64);

  const updated = await request(`/v1/sites/${SITE}/capacity`, {
    method: 'PUT', body: { pendingLimit: 1 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.pendingLimit, 1);
  assert.equal(updated.body.pending, 0);

  const alias = await request(`/v1/sites/${SITE}/quota`);
  assert.equal(alias.status, 200);
  assert.equal(alias.body.pendingLimit, 1);

  const badValue = await request(`/v1/sites/${SITE}/capacity`, {
    method: 'PUT', body: { pendingLimit: 'many' },
  });
  assert.equal(badValue.status, 400);
  assert.equal(badValue.body.error.code, 'invalid_integer');
  const unknownBody = await request(`/v1/sites/${SITE}/capacity`, {
    method: 'PUT', body: { budget: 2, unexpected: true },
  });
  assert.equal(unknownBody.status, 400);
  assert.equal(unknownBody.body.error.code, 'invalid_shape');
  const stationBad = await request('/v1/capacity', { method: 'PUT', body: { unknown: 1 } });
  assert.equal(stationBad.status, 400);
  assert.equal(stationBad.body.error.code, 'invalid_shape');

  const upload = await request('/v1/telemetry', {
    method: 'POST',
    authenticate: false,
    body: { frames: [credentials.frame(2), credentials.frame(3)] },
  });
  assert.equal(upload.status, 200);
  assert.deepEqual(upload.body.results.map((row) => row.outcome),
    ['accepted', 'capacity-backpressure']);
  assert.equal(upload.body.results[1].retryable, true);

  const progress = await request(`/v1/gateways/${GATEWAY}/progress`);
  assert.equal(progress.status, 200);
  assert.equal(progress.body.capacity.sitePendingLimit, 1);
  assert.equal(progress.body.backpressure.count, 1);

  const events = await request(`/v1/gateways/${GATEWAY}/backpressure?limit=10`);
  assert.equal(events.status, 200);
  assert.equal(events.body.entries[0].sequence, 3);

  const siteStatus = await request(`/v1/sites/${SITE}/status`);
  assert.equal(siteStatus.body.capacity.pendingLimit, 1);
  assert.equal(siteStatus.body.backpressure.count, 1);
});

test('lowering a site budget over an existing backlog keeps every durable receipt and only gates new frames', (t) => {
  const { credentials, service } = setup(t);
  const staged = [2, 3, 4].map((sequence) => credentials.frame(sequence));
  assert.deepEqual(submit(service, ...staged).map((row) => row.outcome),
    ['accepted', 'accepted', 'accepted']);
  assert.equal(service.siteCapacity(SITE).pending, 3);

  const view = service.setSiteCapacity(SITE, { pendingLimit: 1 });
  assert.equal(view.pendingLimit, 1);
  assert.equal(view.pending, 3);
  assert.equal(view.overLimit, 2);

  for (const sequence of [2, 3, 4]) {
    assert.equal(service.receipt(GATEWAY, 1, sequence).state, 'held');
  }
  const duplicate = submit(service, staged[1])[0];
  assert.equal(duplicate.outcome, 'duplicate');
  assert.equal(duplicate.receipt.state, 'held');

  const next = credentials.frame(5);
  const blocked = submit(service, next)[0];
  assert.equal(blocked.outcome, 'capacity-backpressure');
  assert.equal(blocked.capacity.reason, 'site-pending-limit');
  assert.throws(() => service.receipt(GATEWAY, 1, 5), { code: 'not_found' });

  // A gap-fill frame drains the whole contiguous run and releases occupancy;
  // the blocked original then goes through unchanged.
  assert.equal(submit(service, credentials.frame(1))[0].receipt.state, 'applied');
  assert.equal(service.siteCapacity(SITE).pending, 0);
  const retried = submit(service, next)[0];
  assert.equal(retried.outcome, 'accepted');
  assert.equal(retried.receipt.state, 'applied');
  assert.equal(service.progress(GATEWAY).contiguous, 5);
});
