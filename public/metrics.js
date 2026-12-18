import { project } from './geometry.js';

export function checkpoints(group) {
  const plan = new Map();
  for (const trip of group.trips) {
    for (const entry of trip.stops) {
      if (!plan.has(entry.checkpoint)) plan.set(entry.checkpoint, { stop: entry.stop, occurrence: entry.occurrence, trips: [] });
      plan.get(entry.checkpoint).trips.push({ trip, entry });
    }
  }
  return plan;
}

function departure(recording, planned, cache) {
  const { trip, entry } = planned;
  if (recording.contestedDepartures.get(trip.id)?.has(entry.sequence)) return { status: 'conflicting' };
  const tracks = recording.trips.get(trip.id) ?? [];
  const explicit = [];
  for (const track of tracks) {
    for (const row of track.readings) {
      if (row.event === 'departure' && row.sequence === entry.sequence) explicit.push(row);
    }
  }
  if (explicit.length > 1) return { status: 'conflicting' };
  if (explicit.length === 1) {
    return { status: 'observed', time: explicit[0].time, vehicle: explicit[0].vehicle };
  }
  if (!tracks.length) return { status: 'unrecorded' };
  // A repeated physical checkpoint can be matched to an explicit passage, but
  // projecting a stop once cannot identify which lap a crossing belongs to.
  if (trip.stops.filter(row => row.stop.id === entry.stop.id).length > 1) return { status: 'unrecorded' };
  const cacheKey = JSON.stringify([trip.pattern.id, entry.stop.id]);
  if (!cache.has(cacheKey)) cache.set(cacheKey, project(recording.shapes.get(trip.pattern.id), entry.stop));
  const anchor = cache.get(cacheKey);
  if (anchor.status !== 'matched') return { status: 'unrecorded' };
  let estimate;
  for (const track of tracks) {
    for (let i = 1; i < track.readings.length; i++) {
      const left = track.readings[i - 1], right = track.readings[i];
      if (!right.bridge || left.match.offset >= anchor.offset || right.match.offset < anchor.offset) continue;
      const fraction = (anchor.offset - left.match.offset) / (right.match.offset - left.match.offset);
      const time = Math.round(left.time + (right.time - left.time) * fraction);
      if (estimate) return { status: 'conflicting' };
      estimate = { status: 'estimated', time, vehicle: track.vehicle, left: left.time, right: right.time };
    }
  }
  return estimate ?? { status: 'unrecorded' };
}

export function classifyInterval(seconds, planned, gap = 1.5, bunch = .5) {
  if (!(planned > 0)) return 'unrated';
  if (seconds >= planned * gap) return 'gap';
  if (seconds <= planned * bunch) return 'bunch';
  return 'regular';
}

// Look up context only for displayed intervals. Keep the full timetable in one
// place even when many measured pairs span the same scheduled trips.
export function scheduledContext(schedule, { lead, next }) {
  const from = schedule.findIndex(row => row.tripId === lead.tripId);
  const to = schedule.findIndex(row => row.tripId === next.tripId);
  return {
    successor: schedule[from + 1],
    between: schedule.slice(Math.min(from, to) + 1, Math.max(from, to)),
  };
}

export function compareSchedule(checkpoint, recording, gap = 1.5, bunch = .5) {
  const cache = new Map();
  const schedule = checkpoint.trips.map(plan => ({
    tripId: plan.trip.id, planned: plan.entry.depart, ...departure(recording, plan, cache),
  })).sort((a, b) => a.planned - b.planned || a.tripId.localeCompare(b.tripId));
  const ordinal = new Map(schedule.map((row, index) => [row.tripId, index]));
  const passed = schedule.filter(row => row.time !== undefined)
    .sort((a, b) => a.time - b.time || ordinal.get(a.tripId) - ordinal.get(b.tripId));
  const intervals = [];
  for (let i = 1; i < passed.length; i++) {
    const lead = passed[i - 1], next = passed[i];
    const at = ordinal.get(lead.tripId);
    const expected = schedule[at + 1] ? schedule[at + 1].planned - lead.planned : null;
    const coverage = ordinal.get(next.tripId) === at + 1 ? 'adjacent' :
      ordinal.get(next.tripId) <= at ? 'different order' : 'intervening trips';
    const seconds = next.time - lead.time;
    intervals.push({ lead, next, expected, seconds, coverage, kind: classifyInterval(seconds, expected, gap, bunch),
      evidence: lead.status === 'observed' && next.status === 'observed' ? 'observed departures' : 'includes estimate' });
  }
  return { schedule, intervals };
}
