import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tableNames } from '../public/schedule.js';

async function accessibility(page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
}

async function checkEvidence(page, kind, lead, next, planned, times) {
  const interval = page.locator('li.' + kind);
  const summary = interval.locator('summary');
  await expect(summary).toHaveAccessibleName('Evidence for ' + lead + ' to ' + next);
  const jump = interval.getByRole('button', { name: times.join(' → ') });
  await jump.focus();
  await page.keyboard.press('Tab');
  await expect(summary).toBeFocused();
  await page.keyboard.press('Enter');
  const reference = interval.locator('.reference');
  await expect(reference).toBeVisible();
  await expect(reference).toContainText('Scheduled reference · 10m');
  await expect(reference).toContainText('Next after ' + lead + ' is ' + next + ' at ' + planned[1]);
  await expect(interval.locator('.trip-evidence p')).toHaveText([
    'Lead · ' + lead + ' Planned ' + planned[0], 'Observed departure ' + times[0],
    'Next · ' + next + ' Planned ' + planned[1], 'Observed departure ' + times[1],
  ]);
  await expect(page.locator('#clock')).toHaveText('08:25:00');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Space');
  await expect(reference).toBeHidden();
  await summary.press('Enter');
  await expect(reference).toBeVisible();
}

test('desktop scrubs the route, compares two disruptions and exports source evidence', async ({ page }, info) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Route 4 replay' })).toBeVisible();
  await expect(page.locator('#clock')).toHaveText('08:25:00');
  await expect(page.locator('#map-count')).toHaveText('1 observed · 1 interpolated');
  await expect(page.locator('[data-vehicle="H-42"]')).toHaveClass(/interpolated/);
  await expect(page.locator('[data-vehicle="H-43"]')).toHaveClass(/observed/);
  await expect(page.locator('li.gap')).toContainText('17m');
  await expect(page.locator('li.bunch')).toContainText('3m');
  await expect(page.locator('#headways')).not.toContainText('null');
  await expect(page.getByRole('row', { name: /h42 08:15:00 08:22:00 7m late Observed departure/ })).toBeVisible();
  await checkEvidence(page, 'gap', 'h41', 'h42', ['08:05:00', '08:15:00'], ['08:05:00', '08:22:00']);
  await accessibility(page);
  await page.screenshot({ path: info.outputPath('dwellclock-desktop.png'), fullPage: true });

  await page.locator('li.gap').getByRole('button').press('Enter');
  await expect(page.locator('#clock')).toHaveText('08:22:00');
  await expect(page.locator('#map-count')).toHaveText('1 observed · 0 interpolated');
  await page.getByRole('button', { name: 'Forward one minute' }).click();
  await expect(page.locator('#clock')).toHaveText('08:23:00');
  await expect(page.locator('#map-count')).toHaveText('0 observed · 0 interpolated');
  const playhead = page.getByRole('slider', { name: 'Service time' });
  await playhead.focus();
  await playhead.press('Home');
  await expect(page.locator('#clock')).toHaveText('08:00:00');
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();

  await page.getByText(/^Recording quality/).click();
  await expect(page.getByText('Exact duplicate rows')).toBeVisible();
  const event = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export review' }).click();
  const file = await event;
  expect(file.suggestedFilename()).toBe('dwellclock-review.json');
  const report = JSON.parse(await readFile(await file.path(), 'utf8'));
  expect(report.intervals.map(row => row.kind)).toEqual(['gap', 'bunch', 'regular']);
  expect(report.quality.unknownTrips).toBe(1);
  expect(report.schedule[1].time - report.schedule[1].planned).toBe(420);
  expect(errors).toEqual([]);

  const stop = page.getByLabel('Headway checkpoint');
  await stop.selectOption({ label: 'Foundry' });
  await expect(page.locator('#headways details')).toHaveCount(0);
  await page.getByLabel('Route and direction').selectOption({ label: '4 · To North Pier' });
  await stop.selectOption({ label: 'Market Hall' });
  await expect(page.locator('#headways summary')).toHaveAccessibleName('Evidence for h45 to h46');
  await expect(page.locator('#headways details[open]')).toHaveCount(0);
});

test('mobile imports a different real file selection and preserves the previous replay on rejection', async ({ browser }, info) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    baseURL: 'http://127.0.0.1:8086' });
  const page = await context.newPage();
  const requests = [];
  page.on('request', request => requests.push(request.url()));
  try {
    await page.goto('/');
    await expect(page.locator('#clock')).toHaveText('08:25:00');
    await checkEvidence(page, 'bunch', 'h42', 'h43', ['08:15:00', '08:25:00'], ['08:22:00', '08:25:00']);
    await accessibility(page);
    await page.screenshot({ path: info.outputPath('dwellclock-narrow.png'), fullPage: true });
    await page.locator('#back').click();
    await page.locator('li.bunch').getByRole('button').press('Space');
    await expect(page.locator('#clock')).toHaveText('08:25:00');

    const files = await Promise.all(tableNames.map(async name => {
      let text = await readFile('examples/harbor/' + name, 'utf8');
      if (name === 'routes.txt') text = text.replace(',4,', ',19R,');
      return { name, mimeType: 'text/plain', buffer: Buffer.from(text) };
    }));
    const customRecording = (await readFile('examples/harbor/positions.csv', 'utf8')).replaceAll('H-', 'Board-');
    const open = page.getByRole('button', { name: 'Import files' });
    const dialog = page.getByRole('dialog', { name: 'Import a service day' });
    await open.click();
    await dialog.getByLabel('GTFS tables').setInputFiles(files);
    await dialog.getByLabel('Vehicle recording CSV').setInputFiles({
      name: 'local-recording.csv', mimeType: 'text/csv', buffer: Buffer.from(customRecording),
    });
    await dialog.getByRole('button', { name: 'Open replay' }).click();
    await expect(page.getByRole('heading', { name: 'Route 19R replay' })).toBeVisible();
    await page.getByRole('combobox', { name: 'Headway checkpoint', exact: true }).selectOption({ label: 'Market Hall' });
    await page.locator('li.bunch').getByRole('button').click();
    await expect(page.locator('[data-vehicle="Board-43"]')).toHaveClass(/observed/);
    await expect(page.getByText('Replay imported.', { exact: true })).toBeVisible();

    await open.click();
    await dialog.getByLabel('Vehicle recording CSV').setInputFiles({
      name: 'invalid.csv', mimeType: 'text/csv', buffer: Buffer.from('invalid\nvalue\n'),
    });
    await dialog.getByRole('button', { name: 'Open replay' }).click();
    await expect(dialog.getByRole('alert')).toContainText('requires the vehicle_id column');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Route 19R replay' })).toBeVisible();
    expect(requests.filter(url => !url.startsWith('http://127.0.0.1:8086/'))).toEqual([]);
  } finally { await context.close(); }
});

const midnight = Date.parse('2026-10-15T00:00:00Z') / 1000;
const departure = (trip, minute) => [trip, trip, midnight + minute * 60, 41.5022, -70.293, 3, 'departure'];

async function overnightReplay(page, rows) {
  const times = await readFile('examples/harbor/stop_times.txt', 'utf8');
  const header = 'vehicle_id,trip_id,timestamp,latitude,longitude,stop_sequence,event';
  await page.route('**/stop_times.txt', route => route.fulfill({
    body: times.replaceAll(',08:', ',24:').replaceAll('24:35:00', '24:36:00'),
  }));
  await page.route('**/positions.csv', route => route.fulfill({
    body: [header, ...rows.map(row => row.join(','))].join('\n'),
  }));
  await page.goto('/');
  await expect(page.locator('#service-label')).toContainText('2026-10-14 · Etc/UTC');
}

test('overnight gap shows estimate samples and incomplete coverage against the immediate successor', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await overnightReplay(page, [
    departure('h41', 5), departure('h43', 25), departure('h43', 26),
    ['d', 'h44', midnight + 2070, 41.50203, -70.2944, '', ''],
    ['d', 'h44', midnight + 2130, 41.50265, -70.29237, '', ''],
  ]);
  const gap = page.locator('li.gap');
  await expect(gap.locator('.interval-duration')).toHaveText('30m 7s');
  await expect(gap.locator('.interval-meta')).toHaveText('10m scheduled · includes estimate · intervening trips');
  await gap.locator('summary').press('Enter');
  await expect(gap.locator('.trip-evidence p')).toHaveText([
    'Lead · h41 Planned 24:05:00', 'Observed departure 24:05:00',
    'Next · h44 Planned 24:36:00', 'Estimated passage 24:35:07', 'Samples 24:34:30 and 24:35:30',
    'h42 Planned 24:15:00', 'Unrecorded', 'h43 Planned 24:25:00', 'Conflicting evidence',
  ]);
  await expect(gap.getByText('Next after h41 is h42 at 24:15:00.')).toBeVisible();
  await expect(gap.getByText(/Coverage is incomplete/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await gap.getByRole('button').press('Enter');
  await expect(page.locator('#clock')).toHaveText('24:35:07');
  await expect(page.getByRole('slider')).toHaveValue('88507');
  const event = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export review' }).click();
  const file = await event;
  const report = JSON.parse(await readFile(await file.path(), 'utf8'));
  expect(report).toMatchObject({ version: 1, date: '2026-10-14', stopId: 'market', intervals: [{
    expected: 600, seconds: 1807, coverage: 'intervening trips', evidence: 'includes estimate',
    lead: { tripId: 'h41', status: 'observed', time: 86700 },
    next: { tripId: 'h44', status: 'estimated', left: 88470, time: 88507, right: 88530 },
  }] });
});

test('different passage order distinguishes a displaced trip from missing evidence and an absent reference', async ({ page }) => {
  await overnightReplay(page, [departure('h43', 13), departure('h42', 15), departure('h44', 20), departure('h41', 22)]);
  const reversed = page.locator('li').filter({ has: page.getByLabel('Evidence for h43 to h42') });
  await reversed.locator('summary').click();
  await expect(reversed.locator('.interval-meta')).toHaveText('11m scheduled · observed departures · different order');
  await expect(reversed.locator('.reference')).toContainText('Next after h43 is h44 at 24:36:00.');
  await expect(reversed.locator('.reference')).toContainText('The timetable puts h42 before h43.');
  const displaced = page.locator('li').filter({ has: page.getByLabel('Evidence for h42 to h44') });
  await displaced.locator('summary').click();
  await expect(displaced.locator('.reference .trip-evidence p')).toHaveText(['h43 Planned 24:25:00', 'Observed departure 24:13:00']);
  await expect(displaced.locator('.reference')).not.toContainText('Coverage is incomplete');
  const last = page.locator('li.unrated');
  await last.locator('summary').click();
  await expect(last.locator('.reference')).toContainText('Unavailable because h44 is the last scheduled trip.');
  await expect(last.locator('.reference')).toContainText('The timetable puts h41 before h44.');
});

test('loopback service exposes only declared static files', async ({ request }) => {
  expect((await request.get('/')).headers()['content-security-policy']).toContain("default-src 'none'");
  expect((await request.head('/examples/harbor/positions.csv')).status()).toBe(200);
  expect((await request.get('/package-lock.json')).status()).toBe(404);
  expect((await request.post('/')).status()).toBe(405);
  expect((await request.get('/', { headers: { Host: 'example.invalid:8086' } })).status()).toBe(421);
});
