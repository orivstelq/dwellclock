import { fileLimit, need } from './files.js';
import { drawRoute } from './diagram.js';
import { checkpoints, compareSchedule, scheduledContext } from './metrics.js';
import { clock, readSchedule, tableNames } from './schedule.js';
import { positionsAt, recordings } from './tracking.js';

const $ = id => document.getElementById(id);
const routes = $('route'), stops = $('checkpoint'), slider = $('time');
const sampleDate = '2026-10-14';
let schedule, data, group, plan, comparison, drawing;
let timestamp = 0, timer = 0, lastFrame = 0, playing = false, cursor = 0;
let request = 0;

function node(tag, className, ...contents) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  item.append(...contents.flat().filter(value => value !== undefined && value !== null));
  return item;
}
function action(text, run, className = '') {
  const item = node('button', className, text);
  item.type = 'button';
  item.addEventListener('click', run);
  return item;
}
function options(control, entries, preferred) {
  control.replaceChildren(...entries.map(([id, name]) => {
    const item = node('option', '', name);
    item.value = id;
    return item;
  }));
  if (preferred) control.value = preferred;
}
function announce(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

function duration(seconds) {
  if (seconds === null) return '—';
  const whole = Math.round(Math.abs(seconds));
  return (whole >= 60 ? Math.floor(whole / 60) + 'm' + (whole % 60 ? ' ' : '') : '') +
    (whole % 60 || whole < 60 ? whole % 60 + 's' : '');
}
const delta = value => value === 0 ? 'On time' : duration(value) + (value < 0 ? ' early' : ' late');
const typeNames = { observed: 'Observed departure', estimated: 'Estimated passage', conflicting: 'Conflicting evidence',
  unrecorded: 'Unrecorded' };
const issueNames = {
  duplicates: 'Exact duplicate rows', conflicts: 'Conflicting vehicle timestamps', reordered: 'Out-of-order rows',
  unknownTrips: 'Unknown trips', inactiveTrips: 'Inactive service', outsideTrip: 'Outside replay window',
  offRoute: 'Off-route GPS points', ambiguous: 'Ambiguous GPS points', sparse: 'Sparse sample intervals',
  discontinuities: 'Other broken links', unmappedDeparture: 'Unmapped departure events',
};

function renderQuality() {
  const { quality } = data;
  $('quality-summary').textContent = quality.observations + ' usable positions from ' + quality.rows + ' input rows';
  $('quality').replaceChildren(node('dl', 'quality-grid', Object.entries(issueNames).map(([key, label]) =>
    node('div', '', node('dt', '', label), node('dd', '', String(quality[key]))))),
  node('p', 'help', 'Counts cover the whole recording. Unknown, inactive and conflicting observations are excluded. Off-route or ambiguous exact points retain their recorded coordinates.'));
}

function start(nextSchedule, nextData, useSample, message) {
  stopPlayback();
  schedule = nextSchedule;
  data = nextData;
  $('service-label').textContent = schedule.date + ' · ' + schedule.zone + ' service clock';
  options(routes, schedule.groups.map(row => [row.id, row.route.name + ' · ' +
    (row.headsign ? 'To ' + row.headsign : 'Direction ' + row.direction)]));
  renderQuality();
  changeRoute(useSample);
  announce(message);
}

function changeRoute(useSample = false) {
  stopPlayback();
  group = schedule.groups.find(row => row.id === routes.value);
  plan = checkpoints(group);
  const entries = [...plan.entries()];
  let selected = useSample ? entries.find(([, row]) => row.stop.id === 'market') : null;
  if (!selected) selected = entries.find(([, row]) => row.trips.length > 1 && row.trips.some(({ trip, entry }) =>
    entry !== trip.stops[0] && entry !== trip.stops.at(-1))) ?? entries.find(([, row]) => row.trips.length > 1) ?? entries[0];
  options(stops, entries.map(([id, row]) => [id, row.stop.name + (row.occurrence > 1 ? ' · Pass ' + row.occurrence : '')]), selected[0]);
  const tracks = data.groups.get(group.id) ?? [];
  slider.min = Math.max(0, Math.min(...group.trips.map(row => row.start), ...tracks.map(row => row.readings[0].time)));
  slider.max = Math.max(Number(slider.min) + 1, ...group.trips.map(row => row.end), ...tracks.map(row => row.readings.at(-1).time));
  $('from-time').textContent = clock(Number(slider.min));
  $('to-time').textContent = clock(Number(slider.max));
  $('shape-label').textContent = [...new Set(group.trips.map(row => row.pattern.source))].join(' · ');
  $('title').textContent = 'Route ' + group.route.name + ' replay';
  timestamp = useSample ? 8 * 3600 + 25 * 60 : Number(slider.min);
  renderCheckpoint();
}

function jump(time) {
  stopPlayback();
  showTime(time);
}

function renderCheckpoint() {
  const chosen = plan.get(stops.value);
  comparison = compareSchedule(chosen, data);
  const label = chosen.stop.name + (chosen.occurrence > 1 ? ' · Pass ' + chosen.occurrence : '');
  $('headway-stop').textContent = label;
  $('schedule-stop').textContent = label + ' · ' + comparison.schedule.length + ' scheduled trips';
  drawing = drawRoute(group, plan, chosen);
  $('map').replaceChildren(drawing.svg);
  renderHeadways();
  renderSchedule();
  showTime(timestamp);
}

function checkpointEvidence(label, trip) {
  const block = node('div', 'trip-evidence',
    node('p', '', node('strong', '', label + trip.tripId), ' ', node('span', '', 'Planned ' + clock(trip.planned))),
    node('p', '', typeNames[trip.status], ' ', trip.time === undefined ? null : node('span', '', clock(trip.time))));
  if (trip.status === 'estimated') {
    block.append(node('p', 'samples', 'Samples ' + clock(trip.left) + ' and ' + clock(trip.right)));
  }
  return block;
}

function intervalEvidence(row, timetable) {
  const { lead, next } = row;
  const summary = node('summary', '', 'Evidence');
  summary.setAttribute('aria-label', 'Evidence for ' + lead.tripId + ' to ' + next.tripId);
  const details = node('details', 'interval-evidence', summary,
    checkpointEvidence('Lead · ', lead), checkpointEvidence('Next · ', next));
  // A single pair can span thousands of scheduled trips.
  details.addEventListener('toggle', () => details.append(scheduledReference(row, timetable)), { once: true });
  return details;
}

function scheduledReference(row, timetable) {
  const { lead, next, expected, coverage } = row;
  const { successor, between } = scheduledContext(timetable, row);
  const reference = node('div', 'reference', node('strong', '', 'Scheduled reference'));
  if (successor) {
    reference.append(' · ' + duration(expected), node('p', '',
      'Next after ' + lead.tripId + ' is ' + successor.tripId + ' at ' + clock(successor.planned) + '.'));
    if (expected === 0) reference.append(node('p', '', 'Unrated because both trips share a planned time.'));
  } else {
    reference.append(node('p', '', 'Unavailable because ' + lead.tripId + ' is the last scheduled trip.'));
  }
  if (coverage === 'different order') {
    reference.append(node('p', '', 'The timetable puts ' + next.tripId + ' before ' + lead.tripId +
      '. Their checkpoint times put them in the opposite order.'));
  }
  if (between.length) {
    reference.append(node('strong', '', 'Scheduled between ' + lead.tripId + ' and ' + next.tripId),
      ...between.map(trip => checkpointEvidence('', trip)));
    if (between.some(trip => trip.time === undefined)) {
      reference.append(node('p', '', 'Coverage is incomplete. A missing checkpoint time cannot tell us whether a trip ran.'));
    } else if (coverage === 'intervening trips') {
      reference.append(node('p', '', 'The intervening trips passed before or after this pair.'));
    }
  }
  return reference;
}

function renderHeadways() {
  const box = $('headways');
  const rows = comparison.intervals;
  if (!rows.length) {
    box.replaceChildren(node('p', 'empty', 'At least two usable checkpoint times are needed to compare headways.'));
    return;
  }
  const flag = row => row.kind === 'gap' || row.kind === 'bunch';
  const flags = rows.filter(flag);
  const list = node('ol', 'intervals', [...flags, ...rows.filter(row => !flag(row))].slice(0, 18).map(row => {
    const type = { gap: 'Gap candidate', bunch: 'Bunch candidate', regular: 'Within thresholds', unrated: 'No scheduled reference' }[row.kind];
    const should = row.expected === null ? 'No next scheduled interval' : duration(row.expected) + ' scheduled';
    const uncertainty = row.coverage === 'adjacent' ? row.evidence : row.evidence + ' · ' + row.coverage;
    return node('li', row.kind, node('div', 'interval-head',
      node('strong', '', type), node('span', 'interval-duration', duration(row.seconds))),
    node('p', 'interval-meta', should + ' · ' + uncertainty),
    action(clock(row.lead.time) + ' → ' + clock(row.next.time), () => jump(row.next.time), 'time-jump'),
    intervalEvidence(row, comparison.schedule));
  }));
  const summary = node('p', 'interval-summary',
    flags.filter(row => row.kind === 'gap').length + ' gap · ' + flags.filter(row => row.kind === 'bunch').length + ' bunch');
  box.replaceChildren(summary, list);
  if (rows.length > 18) box.append(node('p', 'help', 'Showing 18 intervals. Export includes all intervals.'));
}

function renderSchedule() {
  const rows = comparison.schedule;
  const header = node('thead', '', node('tr', '', ['Trip', 'Planned', 'Checkpoint time', 'Difference', 'Evidence'].map(name => {
    const title = node('th', '', name);
    title.scope = 'col';
    return title;
  })));
  const body = node('tbody', '', rows.slice(0, 200).map(row => node('tr', '', node('th', '', row.tripId),
    node('td', 'mono', clock(row.planned)), node('td', 'mono', row.time === undefined ? '—' : action(clock(row.time), () => jump(row.time), 'time-jump')),
    node('td', '', row.time === undefined ? '—' : delta(row.time - row.planned)),
    node('td', '', typeNames[row.status]))));
  $('schedule').replaceChildren(node('table', '', header, body),
    ...(rows.length > 200 ? [node('p', 'help', 'Showing 200 trips. Export includes all scheduled trips.')] : []));
}

function showTime(value) {
  timestamp = Math.floor(Math.min(Number(slider.max), Math.max(Number(slider.min), value)));
  slider.value = String(timestamp);
  slider.setAttribute('aria-valuetext', clock(timestamp));
  $('clock').textContent = clock(timestamp);
  const vehicles = positionsAt(data, group.id, timestamp);
  const mapped = drawing.update(vehicles);
  const observed = vehicles.filter(row => row.provenance === 'observed').length;
  $('map-count').textContent = observed + ' observed · ' + (vehicles.length - observed) + ' interpolated';
  const rail = $('vehicles');
  if (!vehicles.length) {
    rail.replaceChildren(node('p', 'empty', 'No positions available here. Scrub to a nearby recording.'));
    return;
  }
  rail.replaceChildren(node('ul', 'vehicle-list', vehicles.slice(0, 120).map(row => node('li', '',
    node('div', 'vehicle-title', node('strong', '', row.vehicle), node('span', row.provenance,
      row.provenance === 'observed' ? 'Observed' : 'Interpolated')),
    node('p', 'vehicle-time', row.provenance === 'observed'
      ? row.lat.toFixed(5) + ', ' + row.lon.toFixed(5) + ' · ' + row.match.status
      : 'Between ' + clock(row.left) + ' and ' + clock(row.right))))),
  ...(mapped < vehicles.length ? [node('p', 'help', mapped + ' of ' + vehicles.length + ' positions shown on the map.')] : []));
}

function stopPlayback() {
  cancelAnimationFrame(timer);
  playing = false;
  $('play').textContent = 'Play';
}
function tick(now) {
  if (!playing) return;
  if (now - lastFrame >= 75) {
    cursor += (now - lastFrame) / 1000 * Number($('speed').value);
    lastFrame = now;
    showTime(cursor);
    if (Number(slider.max) <= cursor) { stopPlayback(); return; }
  }
  timer = requestAnimationFrame(tick);
}
$('play').addEventListener('click', () => {
  if (!schedule) return;
  if (playing) { stopPlayback(); return; }
  cursor = timestamp === Number(slider.max) ? Number(slider.min) : timestamp;
  playing = true;
  lastFrame = performance.now();
  $('play').textContent = 'Pause';
  timer = requestAnimationFrame(tick);
});
slider.addEventListener('input', () => { if (schedule) jump(Number(slider.value)); });
$('back').addEventListener('click', () => { if (schedule) jump(timestamp - 60); });
$('forward').addEventListener('click', () => { if (schedule) jump(timestamp + 60); });
routes.addEventListener('change', () => changeRoute());
stops.addEventListener('change', renderCheckpoint);

$('export').addEventListener('click', () => {
  if (!comparison) return;
  const checkpoint = plan.get(stops.value);
  const report = { version: 1, date: schedule.date, timeZone: schedule.zone, originUnixSeconds: schedule.origin,
    routeId: group.route.id, direction: group.direction, stopId: checkpoint.stop.id, occurrence: checkpoint.occurrence,
    thresholds: { gap: 1.5, bunch: .5 }, quality: data.quality, ...comparison };
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' }));
  const link = node('a', '');
  link.href = url;
  link.download = 'dwellclock-review.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});
function importData(tables, text, date, sample = false) {
  const next = readSchedule(tables, date);
  const matched = recordings(next, text);
  start(next, matched, sample, sample ? '' : 'Replay imported.');
}

async function demo() {
  const current = ++request;
  announce('Loading the harbor sample…');
  try {
    const files = await Promise.all([...tableNames, 'positions.csv'].map(async name => {
      const response = await fetch('./examples/harbor/' + name);
      if (!response.ok) throw new Error('Sample tables are unavailable.');
      return [name, await response.text()];
    }));
    if (current !== request) return;
    const tables = new Map(files);
    const text = tables.get('positions.csv');
    tables.delete('positions.csv');
    importData(tables, text, sampleDate, true);
  } catch (error) { if (current === request) announce(error.message, true); }
}
$('load-sample').addEventListener('click', demo);
const dialog = $('import-dialog');
$('open').addEventListener('click', () => { $('import-error').textContent = ''; dialog.showModal(); });
$('cancel').addEventListener('click', () => dialog.close());
$('import').addEventListener('submit', async event => {
  event.preventDefault();
  const current = ++request;
  const tableFiles = [...$('files').files];
  const vehicleFile = $('recording').files[0];
  const date = $('date').value;
  const read = async file => new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  $('submit').disabled = true;
  $('import-error').textContent = '';
  try {
    need(tableFiles.length <= 40, 'Select at most 40 extracted files.');
    need(!tableFiles.some(file => file.name === 'frequencies.txt'), 'Frequency-based service is outside this timetable format. Provide a fixed-trip subset.');
    const known = tableFiles.filter(file => tableNames.includes(file.name));
    need(new Set(known.map(file => file.name)).size === known.length, 'A GTFS table was selected twice.');
    need(known.reduce((size, file) => size + file.size, 0) <= fileLimit && vehicleFile.size <= fileLimit,
      'Schedule tables and vehicle recordings each have a 6 MB file limit.');
    const values = await Promise.all(known.map(async file => [file.name, await read(file)]));
    const content = await read(vehicleFile);
    if (current !== request) return;
    importData(new Map(values), content, date);
    dialog.close();
  } catch (error) { if (current === request) $('import-error').textContent = error.message; }
  finally { $('submit').disabled = false; }
});
dialog.addEventListener('close', () => {
  if ($('submit').disabled) request++;
});
demo();
