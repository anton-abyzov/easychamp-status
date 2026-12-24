import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { monitoredFreshness } from '../scripts/freshness-contract.mjs';
import { incidentDocument, retireIncidents } from '../scripts/incidents.mjs';
import { issueBody } from '../scripts/incidents-github.mjs';
import { recordTimeline } from '../scripts/timeline.mjs';

const registry = JSON.parse(readFileSync(new URL('../config/components.json', import.meta.url), 'utf8'));
const monitored = registry.components.filter(c => c.freshness).map(c => ({ id: c.id }));
const retired = { id: 'player-ratings-scrape' };

test('the feed is accepted with or without a retired job, and never returns it', () => {
  assert.deepEqual(monitoredFreshness([...monitored, retired], registry), monitored);
  assert.deepEqual(monitoredFreshness(monitored, registry), monitored);
});
test('unknown, missing, repeated and malformed ids still reject the whole feed', () => {
  assert.equal(monitoredFreshness([...monitored, { id: 'surprise' }], registry), null);
  assert.equal(monitoredFreshness([...monitored.slice(1), retired], registry), null);
  assert.equal(monitoredFreshness([...monitored.slice(1), monitored[1]], registry), null);
  assert.equal(monitoredFreshness([...monitored.slice(1), null], registry), null);
  assert.equal(monitoredFreshness(undefined, registry), null);
});
test('retiring a job closes only its open incident, once, without claiming recovery', () => {
  const open = componentId => ({ id: `${componentId}-1`, componentId, title: 'Job: degraded service', status: 'degraded', reasonCode: 'run_failed', openedAt: '2026-12-21T03:23:22.597Z', updatedAt: '2026-12-21T03:23:22.597Z', resolvedAt: null });
  const payload = incidentDocument({ schemaVersion: 1, incidents: [open(retired.id), open('scraper-pesmaster')] });
  retireIncidents(payload, registry.retiredFreshness, '2026-12-24T12:00:00.000Z');
  retireIncidents(payload, registry.retiredFreshness, '2026-12-24T12:05:00.000Z');
  const [closed, other] = incidentDocument(payload).incidents;
  assert.equal(closed.resolvedAt, '2026-12-24T12:00:00.000Z'); assert.equal(closed.stage, 'resolved'); assert.equal(closed.postmortem, undefined);
  assert.equal(closed.updates.filter(u => u.stage === 'resolved').length, 1);
  assert.match(issueBody(closed), /Closed without recovery: 2026-12-24/); assert.doesNotMatch(issueBody(closed), /Recovery confirmed/);
  assert.equal(other.resolvedAt, null);
});
test('a retired job keeps its recorded timeline', () => {
  const now = Date.parse('2026-12-24T12:00:00Z'), segment = [now / 1000 - 600, now / 1000 - 300, 'o', 2];
  const { timeline } = recordTimeline({ schemaVersion: 1, series: { [retired.id]: [[...segment]], gone: [[...segment]] } }, registry, { probes: {} }, { components: [] }, now);
  assert.deepEqual(timeline.series[retired.id], [segment]); assert.equal(timeline.series.gone, undefined);
});
