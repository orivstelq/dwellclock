import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { csv, fileLimit } from '../public/files.js';
import { buildShape, positionAt, project } from '../public/geometry.js';
import { checkpoints, classifyInterval, compareSchedule, scheduledContext } from '../public/metrics.js';
import { clock, readSchedule, serviceOrigin, serviceTime, tableNames } from '../public/schedule.js';
import { positionsAt, recordings } from '../public/tracking.js';

const fixture = name => readFileSync(new URL('../examples/harbor/' + name, import.meta.url), 'utf8');
const tables = () => new Map(tableNames.map(name => [name, fixture(name)]));
const day = '2026-10-14';
const base = Date.parse(day + 'T00:00:00Z') / 1000;
const at = (minutes, seconds = 0) => 8 * 3600 + minutes * 60 + seconds;
const header = 'vehicle_id,trip_id,timestamp,latitude,longitude,stop_sequence,event\n';
const row = (vehicle, trip, time, lat, lon, extra = ',') => [vehicle, trip, base + time, lat, lon, extra].join(',') + '\n';
const setup = () => {
  const schedule = readSchedule(tables(), day);
  const group = schedule.groups[0];
  return { schedule, group, market: checkpoints(group).get('["market",1]') };
};

test('the synthetic recording yields independent planned and observed intervals', () => {
  const { schedule, group, market } = setup();
  const recording = recordings(schedule, fixture('positions.csv'));
  const report = compareSchedule(market, recording);
  assert.deepEqual(report.schedule.map(entry => [entry.tripId, entry.planned, entry.time, entry.status]), [
    ['h41', at(5), at(5), 'observed'], ['h42', at(15), at(22), 'observed'],
    ['h43', at(25), at(25), 'observed'], ['h44', at(35), at(35), 'observed'],
  ]);
  assert.deepEqual(report.intervals.map(entry => [entry.seconds, entry.expected, entry.kind, entry.evidence]), [
    [17 * 60, 600, 'gap', 'observed departures'], [3 * 60, 600, 'bunch', 'observed departures'],
    [10 * 60, 600, 'regular', 'observed departures'],
  ]);
  const positions = positionsAt(recording, group.id, at(25));
  assert.deepEqual(positions.map(point => [point.vehicle, point.provenance]), [['H-42', 'interpolated'], ['H-43', 'observed']]);
  assert.equal(positions[1].lon, -70.293);
  assert.equal(positions[1].lat, 41.5022);
  assert.deepEqual([positions[0].left, positions[0].right], [at(24, 30), at(25, 30)]);
  assert.equal(recording.quality.duplicates, 1);
  assert.equal(recording.quality.unknownTrips, 1);
  assert.equal(recording.quality.sparse, 1);
});

test('calendar additions and removals preserve service date and GTFS elapsed time through DST', () => {
  const source = tables();
  const schedule = readSchedule(source, day);
  assert.equal(schedule.trips.size, 6);
  assert.equal(schedule.trips.has('holiday'), false);
  assert.equal(readSchedule(source, '2026-10-15').trips.has('holiday'), true);
  source.set('calendar_dates.txt', source.get('calendar_dates.txt') + 'weekday,20261017,1\n');
  assert.equal(readSchedule(source, '2026-10-17').trips.size, 7);
  assert.equal(serviceOrigin('2026-03-08', 'America/New_York'), Date.parse('2026-03-08T04:00:00Z') / 1000);
  assert.equal(serviceOrigin('2026-11-01', 'America/New_York'), Date.parse('2026-11-01T05:00:00Z') / 1000);
  assert.equal(clock(serviceTime('25:15:09')), '25:15:09');
  assert.throws(() => serviceOrigin('2026-02-30', 'Etc/UTC'), /Invalid service date/);
  assert.throws(() => serviceOrigin(day, 'Not/AZone'), /time zone is invalid/);
});

test('unrecorded intermediate trips produce a candidate and an explicit coverage caveat', () => {
  const { schedule, market } = setup();
  const recording = recordings(schedule, header +
    row('one', 'h41', at(5), 41.5022, -70.293, '3,departure') +
    row('three', 'h43', at(25), 41.5022, -70.293, '3,departure'));
  const report = compareSchedule(market, recording);
  assert.equal(report.schedule[1].status, 'unrecorded');
  assert.equal(report.intervals[0].coverage, 'intervening trips');
  assert.equal(report.intervals[0].seconds, 1200);
  assert.equal(report.intervals[0].expected, 600);
  assert.equal(report.intervals[0].kind, 'gap');
  const context = scheduledContext(report.schedule, report.intervals[0]);
  assert.equal(context.successor.tripId, 'h42');
  assert.deepEqual(context.between.map(trip => [trip.tripId, trip.status]), [['h42', 'unrecorded']]);
  assert.deepEqual([classifyInterval(900, 600), classifyInterval(300, 600), classifyInterval(301, 600)], ['gap', 'bunch', 'regular']);
  assert.equal(classifyInterval(3, 0), 'unrated');
});

test('reordered trips keep the leading trip’s own successor or remain unrated', () => {
  const { schedule, market } = setup();
  const departure = (trip, minutes) => row(trip, trip, at(minutes), 41.5022, -70.293, '3,departure');
  const recording = recordings(schedule, header + departure('h43', 13) + departure('h42', 15) +
    departure('h44', 20) + departure('h41', 22));
  const report = compareSchedule(market, recording);
  const [reversed, skipped, last] = report.intervals;
  assert.deepEqual([reversed.coverage, reversed.seconds, reversed.expected, reversed.kind],
    ['different order', 120, 600, 'bunch']);
  assert.equal(scheduledContext(report.schedule, reversed).successor.tripId, 'h44');
  assert.equal(skipped.coverage, 'intervening trips');
  assert.deepEqual(scheduledContext(report.schedule, skipped).between.map(trip => [trip.tripId, trip.time]),
    [['h43', at(13)]]);
  assert.deepEqual([last.coverage, last.expected, last.kind], ['different order', null, 'unrated']);
  assert.equal(scheduledContext(report.schedule, last).successor, undefined);
});

test('after-midnight estimates and their samples stay on the service-day axis', () => {
  const source = tables();
  source.set('stop_times.txt', source.get('stop_times.txt').replaceAll(',08:', ',24:'));
  const schedule = readSchedule(source, day);
  const market = checkpoints(schedule.groups[0]).get('["market",1]');
  const midnight = 86400;
  const recording = recordings(schedule, header +
    row('a', 'h41', midnight + 270, 41.50203, -70.2944) +
    row('a', 'h41', midnight + 330, 41.50265, -70.29237) +
    row('b', 'h42', midnight + 900, 41.5022, -70.293, '3,departure'));
  const [interval] = compareSchedule(market, recording).intervals;
  const { lead, next } = interval;
  assert.deepEqual([lead.left, lead.time, lead.right, next.time].map(clock),
    ['24:04:30', '24:05:07', '24:05:30', '24:15:00']);
  assert.deepEqual([lead.status, next.status, interval.seconds, interval.expected, interval.evidence],
    ['estimated', 'observed', 593, 600, 'includes estimate']);
});

test('conflicting, sparse, off-route and reassigned evidence cannot create interpolated positions', () => {
  const { schedule, group } = setup();
  const conflict = recordings(schedule, header +
    row('a', 'h41', at(4), 41.5021, -70.2935) +
    row('a', 'h41', at(4, 30), 41.5022, -70.293) +
    row('a', 'h41', at(4, 30), 41.5023, -70.293) +
    row('a', 'h41', at(5), 41.5024, -70.2925));
  assert.equal(conflict.quality.conflicts, 1);
  assert.deepEqual(positionsAt(conflict, group.id, at(4, 45)), []);
  const data = recordings(schedule, header +
    row('b', 'h41', at(2), 41.5016, -70.2974) +
    row('b', 'h41', at(5), 41.5022, -70.293) +
    row('b', 'missing', at(5, 20), 41.5026, -70.2924) +
    row('b', 'h41', at(5, 40), 41.5030, -70.2919) +
    row('b', 'h41', at(6), 41.5600, -70.2634));
  assert.deepEqual(positionsAt(data, group.id, at(3)), []);
  assert.deepEqual(positionsAt(data, group.id, at(5, 25)), []);
  assert.deepEqual(positionsAt(data, group.id, at(5, 50)), []);
  const [point] = positionsAt(data, group.id, at(6));
  assert.equal(point.lat, 41.56);
  assert.equal(point.provenance, 'observed');
  assert.equal(point.match.status, 'off-route');
  assert.equal(data.quality.sparse, 1);
});

test('shape projection follows distance through a corner and declines ambiguous retraced alignments', () => {
  const line = buildShape([{ lat: 0, lon: 0 }, { lat: 0, lon: .001 }, { lat: .001, lon: .001 }]);
  const quarter = positionAt(line, line.total / 4);
  assert.ok(Math.abs(quarter.lon - .0005) < 1e-10);
  assert.equal(quarter.lat, 0);
  const threeQuarter = positionAt(line, line.total * .75);
  assert.equal(threeQuarter.lon, .001);
  assert.ok(Math.abs(threeQuarter.lat - .0005) < 1e-10);
  const loop = buildShape([{ lat: 0, lon: 0 }, { lat: 0, lon: .003 }, { lat: 0, lon: 0 }]);
  assert.equal(project(loop, { lat: 0, lon: .001 }).status, 'ambiguous');
  assert.equal(project(line, { lat: 1, lon: .001 }).status, 'off-route');
});

test('derived checkpoint passages remain estimates and conflicts never double-count', () => {
  const { schedule, market } = setup();
  const estimate = recordings(schedule, header +
    row('a', 'h41', at(4, 30), 41.50203, -70.29440) +
    row('a', 'h41', at(5, 30), 41.50265, -70.29237) +
    row('b', 'h42', at(14), 41.50220, -70.29300, '3,departure') +
    row('b', 'h42', at(14, 30), 41.50220, -70.29300, '3,departure') +
    row('c', 'h43', at(25), 41.50220, -70.29300, '3,departure'));
  const result = compareSchedule(market, estimate);
  assert.equal(result.schedule[0].status, 'estimated');
  assert.ok(result.schedule[0].time > at(4, 30) && result.schedule[0].time < at(5, 30));
  assert.equal(result.schedule[1].status, 'conflicting');
  assert.equal(result.intervals.length, 1);
  assert.equal(result.intervals[0].evidence, 'includes estimate');
});

test('a contested explicit checkpoint departure prevents a later GPS estimate', () => {
  const { schedule, market } = setup();
  const bracket = row('a', 'h41', at(4, 30), 41.50203, -70.29440) +
    row('a', 'h41', at(5, 30), 41.50265, -70.29237);
  const withoutClaim = recordings(schedule, header + bracket);
  assert.equal(compareSchedule(market, withoutClaim).schedule[0].status, 'estimated');

  const claimed = row('a', 'h41', at(3), 41.5022, -70.293, '3,departure');
  const conflicting = row('a', 'h41', at(3), 41.5023, -70.293, '3,departure');
  const alreadyConflicted = row('a', 'h41', at(3), 41.5021, -70.293);
  for (const disputed of [claimed + conflicting, conflicting + claimed, alreadyConflicted +
    row('a', 'h41', at(3), 41.5020, -70.293) + claimed]) {
    const data = recordings(schedule, header + disputed + bracket);
    assert.equal(data.quality.conflicts, 1);
    const result = compareSchedule(market, data);
    assert.equal(result.schedule[0].status, 'conflicting');
    assert.equal(result.schedule[0].time, undefined);
  }
});

test('CSV and schedule imports have explicit row, size, time and unsupported-source errors', () => {
  assert.deepEqual(csv('\uFEFFname,value\r\n"quoted ""name""","a,b"\r\n', 'Fixture', ['name']), [{ name: 'quoted "name"', value: 'a,b' }]);
  assert.throws(() => csv('name,name\na,b', 'Fixture'), /repeated/);
  assert.throws(() => csv('name,value\na', 'Fixture'), /field count/);
  assert.throws(() => csv('name\n"unfinished', 'Fixture'), /unclosed/);
  assert.throws(() => csv(' '.repeat(fileLimit + 1), 'Fixture'), /file limit/);
  const blank = tables(); blank.delete('agency.txt');
  assert.throws(() => readSchedule(blank, day), /Select agency.txt/);
  const frequencies = tables(); frequencies.set('frequencies.txt', 'trip_id');
  assert.throws(() => readSchedule(frequencies, day), /Frequency-based/);
  const modified = tables(); modified.set('stop_times.txt', modified.get('stop_times.txt').replace('08:05:00', '48:00:00'));
  assert.throws(() => readSchedule(modified, day), /before 48:00/);
});
