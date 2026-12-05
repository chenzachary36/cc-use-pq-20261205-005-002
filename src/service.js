import { auditPage, appendAudit } from './ledger/chain.js';
import { gatewayProgress } from './intake/progress.js';
import { discardHeld, lookupReceipt } from './intake/receipts.js';
import { ingestBatch } from './intake/sequence.js';
import {
  backpressurePage,
  capacityOptions,
  configureStationCapacity,
  initializeCapacity,
  siteCapacityRequest,
  siteCapacityView,
  setSitePendingLimit,
  stationCapacityRequest,
  stationCapacityView,
} from './intake/capacity.js';
import { openDatabase, queries } from './store/database.js';
import { enrollGateway, enrollment, historicalKey, revocation, revokeKey, rotateKey, rotation } from './trust/registry.js';
import { acknowledge, acknowledgement } from './watch/acknowledgements.js';
import { caseFile } from './watch/casefile.js';
import { incidentPage, siteStatus } from './watch/coverage.js';
import { reevaluateSite, resetCoverage } from './watch/incidents.js';
import { changeRequest, insertSite, lookupSite, publicPolicy, replacePolicy, sitePolicy } from './watch/policy.js';
import { parseBatch } from './wire/packet.js';
import { id, integer, MAX_ORDINAL, MAX_TIME } from './wire/shape.js';

export function createService({ database, clock = Date.now, capacity, limits, quota } = {}) {
  const db = openDatabase(database);
  const q = queries(db);
  const now = () => integer(clock(), 'server time', 1, MAX_TIME);
  const rawCapacity = capacity ?? limits ?? quota ?? {};
  const capacityOverrides = capacityOptions({
    globalPendingLimit: rawCapacity.globalPendingLimit
      ?? rawCapacity.globalLimit ?? rawCapacity.stationLimit ?? rawCapacity.totalPendingLimit,
    sitePendingLimit: rawCapacity.sitePendingLimit
      ?? rawCapacity.siteLimit ?? rawCapacity.perSiteLimit ?? rawCapacity.shareLimit,
  });
  q.write(() => initializeCapacity(q, capacityOverrides, now()));
  return {
    createSite(siteId, value) {
      const site = id(siteId, 'site');
      const policy = sitePolicy(value);
      return q.write(() => {
        const at = now();
        const result = publicPolicy(insertSite(q, site, policy));
        appendAudit(q, { at, site, kind: 'site-created', details: result });
        return { site, policy: result };
      });
    },
    changePolicy(siteId, value) {
      const site = id(siteId, 'site');
      const request = changeRequest(value);
      return q.write(() => {
        const at = now();
        const row = replacePolicy(q, lookupSite(q, site), request);
        const policy = publicPolicy(row);
        appendAudit(q, { at, site, kind: 'policy-changed', details: policy });
        reevaluateSite(q, row, at);
        return { site, policy };
      });
    },
    enroll(value) {
      const request = enrollment(value);
      return q.write(() => enrollGateway(q, request, now()));
    },
    rotate(gatewayId, value) {
      const gateway = id(gatewayId, 'gateway');
      const request = rotation(value);
      return q.write(() => {
        const at = now();
        const { before, after } = rotateKey(q, gateway, request, at);
        discardHeld(q, gateway, before.epoch, at, 'key-rotated');
        resetCoverage(q, gateway, at, 'key-rotated');
        return after;
      });
    },
    revoke(gatewayId, value) {
      const gateway = id(gatewayId, 'gateway');
      const expectedEpoch = revocation(value);
      return q.write(() => {
        const at = now();
        const { before, after, changed } = revokeKey(q, gateway, expectedEpoch, at);
        if (changed) {
          discardHeld(q, gateway, before.epoch, at, 'key-revoked');
          resetCoverage(q, gateway, at, 'key-revoked');
        }
        return after;
      });
    },
    ingest(value) {
      return ingestBatch(q, parseBatch(value), now());
    },
    status(site) {
      return siteStatus(q, id(site, 'site'), now());
    },
    incidents(site, page) {
      return incidentPage(q, id(site, 'site'), page);
    },
    case(site, incidentId) {
      return caseFile(q, id(site, 'site'), integer(incidentId, 'incident', 1, Number.MAX_SAFE_INTEGER));
    },
    acknowledge(siteId, incidentId, value) {
      const site = id(siteId, 'site');
      const incident = integer(incidentId, 'incident', 1, Number.MAX_SAFE_INTEGER);
      const disposition = acknowledgement(value);
      return q.write(() => acknowledge(q, site, incident, disposition, now()));
    },
    progress(gateway) {
      return gatewayProgress(q, id(gateway, 'gateway'), now());
    },
    capacityOverview() {
      return q.read(() => stationCapacityView(q, now()));
    },
    capacity() {
      return q.read(() => stationCapacityView(q, now()));
    },
    configureCapacity(value) {
      const request = stationCapacityRequest(value);
      return q.write(() => configureStationCapacity(q, request, now()));
    },
    updateCapacity(value) {
      const request = stationCapacityRequest(value);
      return q.write(() => configureStationCapacity(q, request, now()));
    },
    setCapacity(value) {
      const request = stationCapacityRequest(value);
      return q.write(() => configureStationCapacity(q, request, now()));
    },
    limitsOverview() {
      return q.read(() => stationCapacityView(q, now()));
    },
    configureLimits(value) {
      const request = stationCapacityRequest(value);
      return q.write(() => configureStationCapacity(q, request, now()));
    },
    siteCapacity(site) {
      return q.read(() => siteCapacityView(q, id(site, 'site'), now()));
    },
    setSiteCapacity(site, value) {
      const siteId = id(site, 'site');
      const request = siteCapacityRequest(value);
      return q.write(() => setSitePendingLimit(q, siteId, request.pendingLimit, now()));
    },
    gatewayBackpressure(gateway, page) {
      return q.read(() => backpressurePage(q, id(gateway, 'gateway'), page ?? {}));
    },
    // Descriptive aliases for the same capacity surface.
    quotaOverview() {
      return q.read(() => stationCapacityView(q, now()));
    },
    configureQuota(value) {
      const request = stationCapacityRequest(value);
      return q.write(() => configureStationCapacity(q, request, now()));
    },
    siteQuota(site) {
      return q.read(() => siteCapacityView(q, id(site, 'site'), now()));
    },
    setSiteQuota(site, value) {
      const siteId = id(site, 'site');
      const request = siteCapacityRequest(value);
      return q.write(() => setSitePendingLimit(q, siteId, request.pendingLimit, now()));
    },
    siteBudget(site) {
      return q.read(() => siteCapacityView(q, id(site, 'site'), now()));
    },
    setSiteBudget(site, value) {
      const siteId = id(site, 'site');
      const request = siteCapacityRequest(value);
      return q.write(() => setSitePendingLimit(q, siteId, request.pendingLimit, now()));
    },
    key(gateway, epoch) {
      return historicalKey(q, id(gateway, 'gateway'), integer(epoch, 'epoch', 1, MAX_ORDINAL));
    },
    receipt(gateway, epoch, sequence) {
      return lookupReceipt(q, {
        gateway: id(gateway, 'gateway'),
        epoch: integer(epoch, 'epoch', 1, MAX_ORDINAL),
        sequence: integer(sequence, 'sequence', 1, MAX_ORDINAL),
      });
    },
    audit(page) {
      return auditPage(q, page);
    },
    close() {
      db.close();
    },
  };
}
