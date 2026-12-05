import { fresh, lookupSite, publicPolicy } from './policy.js';
import { publicIncident } from './incidents.js';
import { loadCapacityConfig, pendingUsage } from '../intake/capacity.js';

function coverageRow(row, policy, now, open, blocked) {
  const latest = row.observed_at === null ? null : {
    epoch: row.reading_epoch,
    sequence: row.sequence,
    observedAt: row.observed_at,
    pressureKpa: row.pressure,
    flowLpm: row.flow,
  };
  let status = 'disabled';
  if (row.enabled) {
    if (!latest) {
      status = 'awaiting';
    } else if (!fresh(latest.observedAt, policy.freshness_ms, now)) {
      status = 'stale';
    } else {
      status = open.length ? 'alert' : 'normal';
    }
  }
  return {
    gateway: row.id,
    epoch: row.epoch,
    contiguous: row.contiguous,
    pending: row.pending,
    status,
    latest,
    openIncidents: open.map(publicIncident),
    backpressure: blocked ?? { count: 0, lastAt: null },
  };
}

export function siteStatus(q, site, now) {
  return q.read(() => {
    const policy = lookupSite(q, site);
    const config = loadCapacityConfig(q);
    const usage = pendingUsage(q);
    const sitePending = usage.sites.get(site) ?? 0;
    const pendingLimit = policy.pending_limit ?? config.site_limit;
    const rows = q.all(`
      SELECT g.id, g.enabled, g.epoch, e.contiguous,
             r.epoch AS reading_epoch, r.sequence, r.observed_at, r.pressure, r.flow,
             (SELECT count(*) FROM frames f WHERE f.gateway = g.id AND f.epoch = g.epoch
                AND f.state = 'held') AS pending
      FROM gateways g JOIN epochs e ON e.gateway = g.id AND e.number = g.epoch
      LEFT JOIN latest r ON r.gateway = g.id
      WHERE g.site = ? ORDER BY g.id`, site);
    const groups = new Map(rows.map(({ id }) => [id, []]));
    for (const incident of q.all(`
      SELECT * FROM incidents WHERE site = ? AND closed_at IS NULL ORDER BY id`, site)) {
      groups.get(incident.gateway).push(incident);
    }
    const blockedRows = q.all(`
      SELECT gateway, COUNT(*) AS count, MAX(at) AS last_at
      FROM backpressure_events WHERE site = ? GROUP BY gateway`, site);
    const blockedByGateway = new Map(blockedRows.map((row) => [row.gateway, {
      count: row.count,
      lastAt: row.last_at ?? null,
    }]));
    const gateways = rows.map((row) => coverageRow(
      row, policy, now, groups.get(row.id), blockedByGateway.get(row.id)));
    const counts = { normal: 0, alert: 0, awaiting: 0, stale: 0, disabled: 0 };
    for (const gateway of gateways) {
      counts[gateway.status]++;
    }
    const complete = gateways.length > counts.disabled && counts.awaiting + counts.stale === 0;
    const status = counts.alert ? 'alert' : complete ? 'normal' : 'unknown';
    const blockedTotals = q.get(`
      SELECT COUNT(*) AS count, MAX(at) AS last_at FROM backpressure_events WHERE site = ?`, site);
    return {
      site,
      evaluatedAt: now,
      policy: publicPolicy(policy),
      status,
      complete,
      counts,
      gateways,
      capacity: {
        pendingLimit,
        shareSource: policy.pending_limit === null ? 'station-default' : 'site-override',
        pending: sitePending,
        free: Math.max(0, pendingLimit - sitePending),
        overLimit: Math.max(0, sitePending - pendingLimit),
        globalPendingLimit: config.global_limit,
        globalPending: usage.station,
        globalFree: Math.max(0, config.global_limit - usage.station),
      },
      backpressure: { count: blockedTotals.count, lastAt: blockedTotals.last_at ?? null },
    };
  });
}

export function incidentPage(q, site, { after, limit }) {
  return q.read(() => {
    lookupSite(q, site);
    const rows = q.all('SELECT * FROM incidents WHERE site = ? AND id > ? ORDER BY id LIMIT ?',
      site, after, limit + 1);
    const entries = rows.slice(0, limit).map(publicIncident);
    return {
      site,
      entries,
      next: entries.at(-1)?.id ?? after,
      hasMore: rows.length > limit,
    };
  });
}
