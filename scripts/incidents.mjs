import { time, LABELS, REASONS } from '../public/model.mjs';
import { normalizeIncidents, safeText, safePublicUrl } from '../public/incident-model.mjs';
import { FAILURE_STATUSES, confirmedStatus, confirmedReason, supersededBySuccess } from './observations.mjs';

export function incidentDocument(payload) {
  if (payload?.schemaVersion !== 1 || !Array.isArray(payload.incidents)) throw new Error('invalid_incident_document');
  const incidents = normalizeIncidents(payload);
  if (incidents.length !== payload.incidents.length || new Set(incidents.map(row => row.id)).size !== incidents.length) throw new Error('invalid_incident_records');
  const open = incidents.filter(row => !row.resolvedAt);
  if (new Set(open.map(row => row.componentId)).size !== open.length) throw new Error('duplicate_open_incidents');
  return { schemaVersion: 1, incidents };
}
export function seedConfirmedIncidents(counters, payload) {
  for (const incident of normalizeIncidents(payload).filter(row => !row.resolvedAt)) {
    const counter = counters[incident.componentId] ||= { bad: 0, good: 0 };
    if (!Object.hasOwn(counter, 'confirmedStatus')) counter.confirmedStatus = incident.status;
    // Counters written before failedAttemptAt existed: the failed attempt that opened a
    // run_failed incident happened no later than the incident, so a success after
    // openedAt is newer than it.
    if (incident.reasonCode === 'run_failed' && counter.confirmedStatus && !Object.hasOwn(counter, 'failedAttemptAt')) counter.failedAttemptAt = incident.openedAt;
  }
}
export function postmortemDraft(incident, at = incident.resolvedAt, recovery = 'two fresh successful observations') {
  const durationMinutes = Math.max(0, Math.round((time(incident.resolvedAt) - time(incident.openedAt)) / 60000));
  return { state: 'draft', generatedAt: at, summary: `Automated evidence-only draft. ${incident.title}. First confirmed issue: ${incident.openedAt}. Recovery confirmed by ${recovery}: ${incident.resolvedAt}. Confirmed incident duration: ${durationMinutes} minutes. Root cause, user impact, remediation and prevention require owner review; the monitor has not established them.` };
}
export function appendIncidentUpdate(incident, { stage, at, message, source = 'monitor', author, evidence, id }) {
  const updateId = id || `${incident.id}-${source}-${at}-${stage}`;
  if (incident.updates.some(update => update.id === updateId)) return false;
  incident.updates.push({ id: updateId, stage, at, message, source, ...(author ? { author } : {}), ...(evidence ? { evidence } : {}) });
  incident.updates.sort((a, b) => time(a.at) - time(b.at));
  incident.stage = stage;
  incident.updatedAt = at;
  return true;
}
const SEVERITY = { degraded: 1, partial_outage: 2, major_outage: 3 };
const JOB_FAILURES = ['run_failed', 'schedule_missed'];
const AVAILABILITY_UPDATE = /^\d+ of the latest \d+ availability checks failed: /;
function availabilityMessage(availability) {
  return `${availability.failed} of the latest ${availability.checked} availability checks failed: ${REASONS[availability.reasonCode] || REASONS.invalid_evidence}. Failures are intermittent; the issue stays open until six consecutive checks pass.`;
}
// Two rules confirm incidents. The consecutive-observation rule needs every probe of a
// service to fail twice in a row; the availability rule confirms intermittent HTTP
// failures (see availabilityState). The consecutive rule runs first and keeps opening,
// escalating and describing incidents; the availability rule then opens or escalates on
// top of it. While availability failures stay confirmed, nothing resolves the incident.
export function advanceIncidents(payload, component, observation, at) {
  payload.schemaVersion = 1;
  payload.incidents = incidentDocument(payload).incidents;
  const availability = observation.availability;
  const latched = Boolean(availability?.confirmed);
  const openIncident = () => payload.incidents.find(incident => incident.componentId === component.id && !incident.resolvedAt);
  if (availability && !latched && availability.failed === 0 && !confirmedStatus(observation.counter) && !FAILURE_STATUSES.includes(component.status)) {
    // The availability rule has cleared (six consecutive passes), no recent check failed and
    // the consecutive rule confirms nothing: that is recovery evidence on any run, not only
    // on the run where the latch dropped. A single unconfirmed render failure does not hold
    // the incident open; if it repeats, the consecutive rule opens a new one.
    const open = openIncident();
    // Only incidents the availability rule confirmed close this way; the rest keep the
    // consecutive rule's recovery evidence.
    if (open?.updates.some(update => update.source === 'monitor' && AVAILABILITY_UPDATE.test(update.message))) {
      open.resolvedAt = at;
      appendIncidentUpdate(open, { stage: 'resolved', at, message: 'Six consecutive availability checks passed.', evidence: { status: component.status, reasonCode: component.reasonCode, observedAt: at } });
      open.postmortem = postmortemDraft(open, at, 'six consecutive passing availability checks');
      return;
    }
  }
  if (observation.isNew) advanceConsecutive(payload, component, observation, at, availability);
  if (!latched) return;
  const open = openIncident();
  const evidence = { status: availability.confirmed, reasonCode: availability.reasonCode, observedAt: at };
  if (!open) {
    if (!observation.availabilityAdvanced) return;
    const incident = { id: `${component.id}-${time(at)}`, componentId: component.id, title: `${component.name}: availability issue`, status: availability.confirmed, reasonCode: availability.reasonCode, openedAt: at, updatedAt: at, resolvedAt: null, stage: 'investigating', updates: [] };
    appendIncidentUpdate(incident, { stage: 'investigating', at, message: availabilityMessage(availability), evidence });
    payload.incidents.unshift(incident);
  } else if ((SEVERITY[availability.confirmed] || 0) > (SEVERITY[open.status] || 0)) {
    // Never shown as less severe than the confirmed availability failures.
    open.status = availability.confirmed; open.reasonCode = availability.reasonCode;
    if (open.title.endsWith(': degraded performance') || open.title.endsWith(': degraded service')) open.title = `${component.name}: availability issue`;
    appendIncidentUpdate(open, { stage: open.stage === 'monitoring' ? 'investigating' : open.stage, at, message: availabilityMessage(availability), evidence });
  } else if (observation.availabilityAdvanced && time(open.updatedAt) < time(at)) open.updatedAt = at;
}
function advanceConsecutive(payload, component, observation, at, availability) {
  const latched = Boolean(availability?.confirmed);
  const open = payload.incidents.find(incident => incident.componentId === component.id && !incident.resolvedAt);
  const evidence = { status: component.status, reasonCode: component.reasonCode, observedAt: component.observedAt };
  const confirmed = confirmedStatus(observation.counter);
  // The incident carries the higher confirmed severity of the two rules, with the reason of
  // the check that confirmed it. A single worse check is reported as the latest check, never
  // as confirmed.
  const byAvailability = latched && (SEVERITY[availability.confirmed] || 0) > (SEVERITY[confirmed] || 0);
  const status = byAvailability ? availability.confirmed : confirmed;
  const reasonCode = byAvailability ? availability.reasonCode : confirmedReason(observation.counter) || component.reasonCode;
  const latest = status === component.status && reasonCode === component.reasonCode ? '' : ` Latest check: ${LABELS[component.status].toLowerCase()}, ${REASONS[component.reasonCode] || REASONS.invalid_evidence}.`;
  const message = lead => byAvailability ? `${availabilityMessage(availability)}${latest}` : `${lead} ${LABELS[status].toLowerCase()}: ${REASONS[reasonCode] || REASONS.invalid_evidence}.${latest}`;
  const streak = FAILURE_STATUSES.includes(component.status) && observation.counter.bad >= 2 && confirmed;
  if (streak) {
    evidence.confirmedStatus = status;
    if (!open) {
      const latency = ['slow', 'rendering_slow'].includes(reasonCode);
      const incident = { id: `${component.id}-${time(at)}`, componentId: component.id, title: `${component.name}: ${status === 'degraded' ? (latency ? 'degraded performance' : 'degraded service') : 'availability issue'}`, status, reasonCode, openedAt: at, updatedAt: at, resolvedAt: null, stage: 'investigating', updates: [] };
      const deadline = component.samples.find(sample => time(sample.nextDueAt) !== null)?.nextDueAt;
      if (deadline) incident.deadlineAt = new Date(time(deadline)).toISOString();
      appendIncidentUpdate(incident, { stage: 'investigating', at, message: message('Two fresh observations confirmed'), evidence });
      payload.incidents.unshift(incident);
    } else {
      const changed = open.status !== status || open.reasonCode !== reasonCode;
      open.status = status;
      open.reasonCode = reasonCode;
      if (status !== 'degraded' && (open.title.endsWith(': degraded performance') || open.title.endsWith(': degraded service'))) open.title = `${component.name}: availability issue`;
      if (changed || open.stage === 'monitoring') appendIncidentUpdate(open, { stage: open.stage === 'monitoring' ? 'investigating' : open.stage, at, message: message('Fresh observations continue to confirm'), evidence });
      else open.updatedAt = at;
    }
  } else if (open && component.status === 'operational' && !latched) {
    // A passing observation cannot resolve the incident while availability failures stay confirmed.
    if (observation.counter.good >= 2) {
      open.resolvedAt = at;
      appendIncidentUpdate(open, { stage: 'resolved', at, message: 'Two fresh successful observations confirmed recovery.', evidence });
      open.postmortem = postmortemDraft(open, at);
    } else appendIncidentUpdate(open, { stage: 'monitoring', at, message: 'One fresh successful observation received. The incident remains open pending a second fresh successful observation.', evidence });
  } else if (open && JOB_FAILURES.includes(open.reasonCode) && component.status === 'unknown' && (observation.superseded || (!confirmedStatus(observation.counter) && supersededBySuccess(component, time(open.updatedAt))))) {
    // A scheduled job whose destination cannot be verified never reports operational. A run
    // completed after the failure clears the confirmation (recordObservation); the incident
    // closes with it, so the next failure opens and announces a new one. An incident left
    // open by a confirmation cleared earlier closes only on a success newer than its last
    // activity, and says that earlier recoveries may have been folded into it.
    const fresh = observation.superseded;
    open.resolvedAt = at;
    appendIncidentUpdate(open, { stage: 'resolved', at, message: fresh ? 'A scheduled run completed successfully after the failure. Destination freshness is still unverified.' : 'A scheduled run completed successfully after the last recorded failure. Earlier recoveries did not close this incident, so later failures may be folded into it. Destination freshness is still unverified.', evidence });
    open.postmortem = postmortemDraft(open, at, fresh ? 'a successful scheduled run after the failure' : 'a successful scheduled run after the last recorded failure');
    if (!fresh) open.postmortem.summary += ' Earlier recoveries were not recorded, so the duration is an upper bound.';
  } else if (open && ['unknown', 'maintenance'].includes(component.status)) {
    const last = open.updates.at(-1);
    if (last?.evidence?.status !== component.status || last?.evidence?.reasonCode !== component.reasonCode) appendIncidentUpdate(open, { stage: open.stage, at, message: `Latest evidence is ${LABELS[component.status].toLowerCase()}: ${REASONS[component.reasonCode] || REASONS.invalid_evidence}. The incident remains open; recovery is unconfirmed.`, evidence });
  }
  // A confirmed level can step down without two consecutive failures (a lesser failure or a
  // pass displacing the last worse check). The open incident follows it, so the public
  // severity never stays above what either rule still confirms. Escalations are left to the
  // streak above and the availability rule, which also retitle the incident and move it out
  // of monitoring.
  if (!streak && open && !open.resolvedAt && status && (SEVERITY[status] || 0) < (SEVERITY[open.status] || 0)) {
    open.status = status;
    open.reasonCode = reasonCode;
    // Its own id: a monitoring update from the same observation must not swallow it.
    appendIncidentUpdate(open, { stage: open.stage, at, message: message('Fresh observations now confirm'), evidence: { ...evidence, confirmedStatus: status }, id: `${open.id}-monitor-${at}-severity` });
  }
}
// A job taken off the board can never report recovery, so its open incident closes without one.
export const RETIRED_MESSAGE = 'This job was retired and is no longer monitored. The incident is closed without a recovery.';
export function retireIncidents(payload, retired = [], at) {
  for (const incident of payload.incidents) {
    if (incident.resolvedAt || !retired.includes(incident.componentId)) continue;
    incident.resolvedAt = at;
    appendIncidentUpdate(incident, { stage: 'resolved', at, message: RETIRED_MESSAGE });
  }
}
export function applyOwnerUpdate(payload, input, context) {
  const incidents = incidentDocument(payload).incidents;
  const incident = incidents.find(row => row.id === input.incidentId);
  if (!incident) throw new Error('incident_not_found');
  if (!['investigating', 'identified', 'monitoring', 'writeup_published'].includes(input.stage) || !safeText(input.message)) throw new Error('invalid_owner_update');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(context.login || '') || time(context.at) === null || time(context.at) < time(incident.updatedAt)) throw new Error('invalid_owner_context');
  if (incident.resolvedAt && input.stage !== 'writeup_published') throw new Error('resolved_incident_immutable');
  const url = input.stage === 'writeup_published' ? safePublicUrl(input.url) : null;
  if (input.stage === 'writeup_published' && (!incident.resolvedAt || !url)) throw new Error('published_writeup_requires_resolved_incident_and_safe_url');
  if (input.stage !== 'writeup_published' && input.url) throw new Error('unexpected_writeup_url');
  if (incident.updates.some(update => update.id === context.updateId)) return { schemaVersion: 1, incidents };
  const last = incident.updates.at(-1);
  if (last?.id === context.updateId || (last?.source === 'owner' && last.stage === input.stage && last.message === input.message.trim() && (input.stage !== 'writeup_published' || incident.postmortem?.url === url))) return { schemaVersion: 1, incidents };
  appendIncidentUpdate(incident, { stage: input.stage, at: context.at, message: input.message.trim(), source: 'owner', author: { login: context.login }, id: context.updateId });
  if (input.stage === 'writeup_published') incident.postmortem = { ...(incident.postmortem || postmortemDraft(incident)), state: 'published', summary: input.message.trim(), url, publishedAt: context.at };
  return { schemaVersion: 1, incidents };
}
