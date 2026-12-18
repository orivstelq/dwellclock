# Dwellclock

Review transit service against the timetable. Dwellclock replays recorded vehicle positions on a local route diagram and compares checkpoint departures, with separate labels for raw observations, interpolated positions and estimated passage times.

![Harbor Crosstown replay with the scheduled route, a measured gap, a measured bunch, and both position labels](docs/screenshots/desktop.png)

[Narrow layout](docs/screenshots/narrow.png)

## Run

Install Node.js 24 or newer. The application has no runtime package dependencies.

```sh
git clone https://github.com/orivstelq/dwellclock.git
cd dwellclock
npm start
```

Open [127.0.0.1:8086](http://127.0.0.1:8086). Set `PORT` to change the loopback port.

## Review a service day

1. Choose the route, direction and headway checkpoint. The diagram uses GTFS shape points where available. The headway table compares successive usable times at the same stop and stop occurrence.
2. Scrub **Service time** or select **Play**. Select a time in the timetable or a headway interval to move the playhead there. Filled markers are raw recorded positions. Dashed diamonds are interpolation between compatible samples.
3. Review the planned and recorded departures and open **Recording quality** for duplicate, conflicted, missing-trip, off-route and sparse-sample counts.
4. Export the selected checkpoint's planned and recorded times, interval evidence and quality counts as JSON.

## Walk through the headway evidence

Run `npm start`, open [the local replay](http://127.0.0.1:8086), and leave the bundled route on **4 · To Galleries** at **Market Hall**. The clock starts at 08:25 with one observed position and one interpolated position.

1. In **Headway review**, tab from the **08:05:00 → 08:22:00** button to **Evidence**. Press Enter to expand the 17-minute gap. Both departures were observed. Trip `h41` left on time at 08:05. Its scheduled successor `h42` was due at 08:15 and left at 08:22. The reference is 10 minutes.
2. Press Space to collapse the evidence. Shift+Tab back to the time button and press Enter to jump to 08:22. Opening the evidence alone leaves the clock in place.
3. Open **Evidence** for the 3-minute bunch. The same late `h42` now leads. Trip `h43` left at 08:25 as planned. The reference runs from 08:15 to 08:25. The time button jumps to 08:25.
4. Switch to **4 · To North Pier** and choose **Market Hall** again. The interval now covers `h45` and `h46`. **Export review** saves the selected comparison, with times in service-day seconds.

For the synthetic cases, stop the local server and follow [Verify](#verify). To rerun just the overnight and reordered examples, use `npm run test:browser -- --grep 'overnight gap|different passage order'`. The tests substitute data in Chromium without editing the sample files.

- The overnight gap runs from an observed 24:05:00 to an estimated 24:35:07, bracketed by 24:34:30 and 24:35:30. The service date remains October 14. The 10-minute reference still ends at `h42`. Its time is missing and `h43` has conflicting evidence. Neither establishes a cancellation.
- When `h43` passes before `h42`, its reference still ends at the next scheduled trip, `h44`, 11 minutes later in this test. When `h44` leads, it has no scheduled successor and the interval is unrated.

## Use your data

Extract the GTFS feed and choose **Import files**. Select the schedule tables together, a recording CSV and a service date. Start with the [bundled local example](examples/harbor) or [prepare your own files](docs/formats.md).

The supported schedule subset uses fixed trips with explicit stop times and a direction, and one agency timezone. Position-only recordings can produce estimated passages when safe bounds establish a checkpoint crossing. The importer also accepts explicit observed departure events. Headway flags are operational candidates. Gaps in the recording can look like gaps in service.

## Verify

```sh
npm ci --ignore-scripts
npm test
npx playwright install chromium
npm run test:browser
```

The Node suite checks independently specified headways, service dates and daylight saving changes, shape geometry, safe interpolation, and import bounds. Chromium exercises desktop and narrow playback, real file selection, report export, keyboard scrubbing, and the static loopback boundary.

[Design](docs/design.md) · [Data formats](docs/formats.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
