import { requireThat } from '../errors.js';
import { appendAudit } from '../ledger/chain.js';
import {
  DEFAULT_GLOBAL_PENDING_LIMIT,
  DEFAULT_SITE_PENDING_LIMIT,
  MAX_PENDING_LIMIT,
} from '../store/schema.js';
import { integer } from '../wire/shape.js';
import { lookupGateway } from '../trust/registry.js';
import { lookupSite } from '../watch/policy.js';

// The pending-disposal resource is the set of frames durably staged in the
// `held` state: authenticated, inside the per-device window, waiting for the
// contiguous prefix to catch up. Every held row occupies one slot; settling
// (applied/ignored) or discarding (rotation/revocation) releases it again.

export const BACKPRESSURE_REASONS = ['site-pending-limit', 'station-pending-limit'];
const RECENT_EVENTS = 10;
const SITE_RECENT_EVENTS = 20;

export function capacityOptions(value = {}) {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value),
    'invalid_shape', 'capacity options must be an object');
  const options = {};
  if (Object.hasOwn(value, 'globalPendingLimit') && value.globalPendingLimit !== undefined) {
    options.globalPendingLimit = integer(value.globalPendingLimit, 'globalPendingLimit', 0, MAX_PENDING_LIMIT);
  }
  if (Object.hasOwn(value, 'sitePendingLimit') && value.sitePendingLimit !== undefined) {
    options.sitePendingLimit = integer(value.sitePendingLimit, 'sitePendingLimit', 0, MAX_PENDING_LIMIT);
  }
  return options;
}

export function stationCapacityRequest(value) {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value),
    'invalid_shape', 'capacity update must be an object');
  const allowed = ['globalPendingLimit', 'sitePendingLimit'];
  requireThat(Object.keys(value).every((key) => allowed.includes(key)),
    'invalid_shape', 'capacity update only accepts globalPendingLimit and sitePendingLimit');
  const request = {};
  for (const key of allowed) {
    if (Object.hasOwn(value, key)) {
      request[key] = integer(value[key], key, 0, MAX_PENDING_LIMIT);
    }
  }
  requireThat(Object.keys(request).length > 0, 'invalid_shape',
    'capacity update must set globalPendingLimit or sitePendingLimit');
  return request;
}

const SITE_LIMIT_KEYS = ['pendingLimit', 'limit', 'quota', 'budget'];

export function siteCapacityRequest(value) {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value),
    'invalid_shape', 'site capacity update must be an object');
  const key = SITE_LIMIT_KEYS.find((candidate) => Object.hasOwn(value, candidate));
  requireThat(key !== undefined && Object.keys(value).every((name) => SITE_LIMIT_KEYS.includes(name)),
    'invalid_shape', 'site capacity update accepts a pendingLimit (or limit/quota/budget) value');
  const raw = value[key];
  if (raw === null) {
    return { pendingLimit: null };
  }
  return { pendingLimit: integer(raw, 'pendingLimit', 0, MAX_PENDING_LIMIT) };
}

export function loadCapacityConfig(q) {
  const row = q.get('SELECT * FROM capacity_config WHERE id = 1');
  if (!row) {
    // Defensive fallback for databases created before the singleton seed ran.
    q.run(`INSERT INTO capacity_config(id, global_limit, site_limit, revision, updated_at)
      VALUES (1, ?, ?, 1, 0)`, DEFAULT_GLOBAL_PENDING_LIMIT, DEFAULT_SITE_PENDING_LIMIT);
    return q.get('SELECT * FROM capacity_config WHERE id = 1');
  }
  return row;
}

// Constructor/env overrides seed the singleton on first open and are applied
// whenever a service is created with explicit limits; operator edits persist
// in the same row and survive process restarts.
export function initializeCapacity(q, options, now) {
  const config = loadCapacityConfig(q);
  const patch = [];
  const parameters = [];
  if (options.globalPendingLimit !== undefined && options.globalPendingLimit !== config.global_limit) {
    patch.push('global_limit = ?');
    parameters.push(options.globalPendingLimit);
  }
  if (options.sitePendingLimit !== undefined && options.sitePendingLimit !== config.site_limit) {
    patch.push('site_limit = ?');
    parameters.push(options.sitePendingLimit);
  }
  if (patch.length) {
    patch.push('revision = revision + 1', 'updated_at = ?');
    parameters.push(now);
    q.run(`UPDATE capacity_config SET ${patch.join(', ')} WHERE id = 1`, ...parameters);
  }
  return loadCapacityConfig(q);
}

export function publicCapacityConfig(row) {
  return {
    revision: row.revision,
    updatedAt: row.updated_at || null,
    globalPendingLimit: row.global_limit,
    sitePendingLimit: row.site_limit,
  };
}

export function configureStationCapacity(q, request, now) {
  loadCapacityConfig(q);
  const sets = ['revision = revision + 1', 'updated_at = ?'];
  const parameters = [now];
  if (request.globalPendingLimit !== undefined) {
    sets.push('global_limit = ?');
    parameters.push(request.globalPendingLimit);
  }
  if (request.sitePendingLimit !== undefined) {
    sets.push('site_limit = ?');
    parameters.push(request.sitePendingLimit);
  }
  q.run(`UPDATE capacity_config SET ${sets.join(', ')} WHERE id = 1`, ...parameters);
  return publicCapacityConfig(loadCapacityConfig(q));
}

export function effectiveSiteLimit(siteRow, config) {
  return siteRow.pending_limit ?? config.site_limit;
}

export function setSitePendingLimit(q, siteId, pendingLimit, now) {
  const siteRow = lookupSite(q, siteId);
  const previous = siteRow.pending_limit ?? null;
  q.run('UPDATE sites SET pending_limit = ? WHERE id = ?', pendingLimit, siteId);
  appendAudit(q, {
    at: now, kind: 'site-capacity-changed', site: siteId, details: {
      previousPendingLimit: previous,
      pendingLimit: pendingLimit,
      shareSource: pendingLimit === null ? 'station-default' : 'site-override',
    },
  });
  return siteCapacityView(q, siteId, now);
}

// Live occupancy derived from durable frame rows, so settle/discard and
// restart all reflect the true pending space without extra counters to drift.
export function pendingUsage(q) {
  const station = q.get(`SELECT COUNT(*) AS count FROM frames WHERE state = 'held'`).count;
  const rows = q.all(`
    SELECT g.site AS site, COUNT(*) AS count
    FROM frames f JOIN gateways g ON g.id = f.gateway
    WHERE f.state = 'held'
    GROUP BY g.site`);
  return { station, sites: new Map(rows.map((row) => [row.site, row.count])) };
}

function publicEvent(row) {
  return {
    id: row.id,
    at: row.at,
    site: row.site,
    gateway: row.gateway,
    epoch: row.epoch,
    sequence: row.sequence,
    digest: row.digest,
    reason: row.reason,
    retryable: Boolean(row.retryable),
    usage: {
      sitePending: row.site_pending,
      siteLimit: row.site_limit,
      stationPending: row.station_pending,
      stationLimit: row.station_limit,
    },
  };
}

function recentEvents(q, where, parameters, limit) {
  const rows = q.all(`SELECT * FROM backpressure_events WHERE ${where} ORDER BY id DESC LIMIT ?`,
    ...parameters, limit);
  return rows.reverse().map(publicEvent);
}

function blockedSummary(q, scopeColumn, scopeValue) {
  const row = q.get(`SELECT COUNT(*) AS count, MAX(at) AS last_at FROM backpressure_events
    WHERE ${scopeColumn} = ?`, scopeValue);
  return { count: row.count, lastAt: row.last_at ?? null };
}

export function recordBackpressure(q, frame, context, now) {
  const { data, digest } = frame;
  q.run(`
    INSERT INTO backpressure_events(at, site, gateway, epoch, sequence, digest, reason,
      site_pending, site_limit, station_pending, station_limit, retryable)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  now, data.site, data.gateway, data.epoch, data.sequence, digest, context.reason,
  context.sitePending, context.siteLimit, context.stationPending, context.globalLimit);
  appendAudit(q, {
    at: now, kind: 'frame-backpressured', site: data.site, details: {
      gateway: data.gateway,
      epoch: data.epoch,
      sequence: data.sequence,
      digest,
      reason: context.reason,
      sitePending: context.sitePending,
      siteLimit: context.siteLimit,
      stationPending: context.stationPending,
      globalLimit: context.globalLimit,
    },
  });
}

// Admission gate for a brand-new frame that would remain `held` after intake
// (sequence strictly beyond the next contiguous position). Authentication,
// duplicate/conflict/epoch/window/future checks have already passed. Frontier
// gap-fill frames never reach this gate: they are retained and immediately
// drained in the same transaction, releasing whatever prefix they complete.
export function admitPendingFrame(q, frame, now) {
  const { data } = frame;
  const config = loadCapacityConfig(q);
  const siteRow = lookupSite(q, data.site);
  const usage = pendingUsage(q);
  const sitePending = usage.sites.get(data.site) ?? 0;
  const siteLimit = effectiveSiteLimit(siteRow, config);
  const stationPending = usage.station;
  const globalLimit = config.global_limit;

  const context = { sitePending, siteLimit, stationPending, globalLimit };
  if (sitePending + 1 > siteLimit) {
    const blocked = { ...context, reason: 'site-pending-limit' };
    recordBackpressure(q, frame, blocked, now);
    return { admitted: false, result: backpressureResult(data, blocked) };
  }
  if (stationPending + 1 > globalLimit) {
    const blocked = { ...context, reason: 'station-pending-limit' };
    recordBackpressure(q, frame, blocked, now);
    return { admitted: false, result: backpressureResult(data, blocked) };
  }
  return { admitted: true };
}

export function backpressureResult(data, context) {
  return {
    gateway: data.gateway,
    epoch: data.epoch,
    sequence: data.sequence,
    outcome: 'capacity-backpressure',
    retryable: true,
    capacity: {
      reason: context.reason,
      site: { pending: context.sitePending, limit: context.siteLimit },
      station: { pending: context.stationPending, limit: context.globalLimit },
    },
  };
}

export function siteCapacityView(q, siteId, now) {
  const siteRow = lookupSite(q, siteId);
  const config = loadCapacityConfig(q);
  const usage = pendingUsage(q);
  const pending = usage.sites.get(siteId) ?? 0;
  const limit = effectiveSiteLimit(siteRow, config);
  const summary = blockedSummary(q, 'site', siteId);
  const recent = recentEvents(q, 'site = ?', [siteId], SITE_RECENT_EVENTS);
  const gateways = q.all(`
    SELECT g.id AS gateway, g.epoch AS epoch, g.enabled AS enabled,
      (SELECT COUNT(*) FROM frames f
         WHERE f.gateway = g.id AND f.epoch = g.epoch AND f.state = 'held') AS pending,
      (SELECT COUNT(*) FROM backpressure_events b WHERE b.gateway = g.id) AS blocked_count,
      (SELECT MAX(at) FROM backpressure_events b WHERE b.gateway = g.id) AS last_blocked_at,
      (SELECT MAX(received_at) FROM frames f WHERE f.gateway = g.id) AS last_received_at
    FROM gateways g WHERE g.site = ? ORDER BY g.id`, siteId).map((row) => ({
      gateway: row.gateway,
      epoch: row.epoch,
      enabled: Boolean(row.enabled),
      pending: row.pending,
      pendingLimit: limit,
      backpressure: { count: row.blocked_count, lastAt: row.last_blocked_at ?? null },
      lastReceivedAt: row.last_received_at ?? null,
      lastBlockedAt: row.last_blocked_at ?? null,
    }));
  return {
    site: siteId,
    evaluatedAt: now,
    pendingLimit: limit,
    pending,
    free: Math.max(0, limit - pending),
    overLimit: Math.max(0, pending - limit),
    shareSource: siteRow.pending_limit === null ? 'station-default' : 'site-override',
    station: {
      globalPendingLimit: config.global_limit,
      pending: usage.station,
      free: Math.max(0, config.global_limit - usage.station),
    },
    backpressure: { ...summary, recent },
    gateways,
  };
}

export function stationCapacityView(q, now) {
  const config = loadCapacityConfig(q);
  const usage = pendingUsage(q);
  const sites = q.all('SELECT id, pending_limit FROM sites ORDER BY id').map((siteRow) => {
    const pending = usage.sites.get(siteRow.id) ?? 0;
    const limit = effectiveSiteLimit(siteRow, config);
    const summary = blockedSummary(q, 'site', siteRow.id);
    return {
      site: siteRow.id,
      pendingLimit: limit,
      shareSource: siteRow.pending_limit === null ? 'station-default' : 'site-override',
      pending,
      free: Math.max(0, limit - pending),
      overLimit: Math.max(0, pending - limit),
      backpressure: summary,
    };
  });
  const totals = q.get('SELECT COUNT(*) AS count, MAX(at) AS last_at FROM backpressure_events');
  return {
    evaluatedAt: now,
    limits: publicCapacityConfig(config),
    usage: {
      stationPending: usage.station,
      stationFree: Math.max(0, config.global_limit - usage.station),
      sites,
    },
    backpressure: { count: totals.count, lastAt: totals.last_at ?? null },
  };
}

export function gatewayCapacitySection(q, gateway, now) {
  const registered = lookupGateway(q, gateway);
  const config = loadCapacityConfig(q);
  const siteRow = lookupSite(q, registered.site);
  const usage = pendingUsage(q);
  const sitePending = usage.sites.get(registered.site) ?? 0;
  const siteLimit = effectiveSiteLimit(siteRow, config);
  const summary = blockedSummary(q, 'gateway', gateway);
  const recent = recentEvents(q, 'gateway = ?', [gateway], RECENT_EVENTS);
  return {
    evaluatedAt: now,
    capacity: {
      site: registered.site,
      sitePendingLimit: siteLimit,
      sitePending,
      siteFree: Math.max(0, siteLimit - sitePending),
      globalPendingLimit: config.global_limit,
      globalPending: usage.station,
      globalFree: Math.max(0, config.global_limit - usage.station),
    },
    backpressure: { ...summary, recent },
  };
}

export function backpressurePage(q, gateway, { after = 0, limit = 50 } = {}) {
  lookupGateway(q, gateway);
  const rows = q.all(`SELECT * FROM backpressure_events WHERE gateway = ? AND id > ?
    ORDER BY id LIMIT ?`, gateway, after, limit + 1);
  const entries = rows.slice(0, limit).map(publicEvent);
  return {
    gateway,
    entries,
    next: entries.at(-1)?.id ?? after,
    hasMore: rows.length > limit,
  };
}
