'use strict';
// Focused checks for the capture's diagnostic boundary, privacy, restart race and phone-readable QR payload.
const assert = require('assert');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const { SeatCapture, safeShape } = require(path.join(root, 'apps/cockpit_combo/seat_capture'));
const { plainTextPages } = require(path.join(root, 'kit/runtime/qrlog'));
const qr = require(path.join(root, 'kit/runtime/qr'));
const flush = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
    let ms = Date.UTC(2026, 11, 10, 12), reads = [];
    const link = {
        available: true,
        discover: async () => new Map([[0x53, '0F2140'], [0x59, '0F9999'], [0x6D, '0F2140']]),
        read: async (addr, did) => {
            reads.push([addr, did]);
            return did === 0xD7F3 ? [0x62, 0xD7, 0xF3, 0x01, 0x00, 0x00] : [0x62, 0xD7, 0xF5, 0x01, 0x01];
        },
    };
    const capture = new SeatCapture({ link, now: () => ms });
    capture.start(); await flush();
    assert.deepStrictEqual(reads, [[0x53, 0xD7F3], [0x53, 0xD7F5]], 'only exact SPNM address/index matches are read');
    assert(/F150 candidates 0x53=0F2140 0x59=0F9999/.test(capture.exportText()));
    assert(/switch=up/.test(capture.exportText()) && /direction=up/.test(capture.exportText()));
    capture.signal('statusSeatAdjustmentDR', { statusSeatMovement: 'SEAT_UP', profileName: 'PRIVATE', vehicleVIN: 'WBA12345678901234' });
    capture.signal('statusSeatAdjustmentDR', { statusSeatMovement: 'SEAT_UP' }, 'ComfortFunctionIuK');
    assert(/statusSeatMovement:SEAT_UP/.test(capture.exportText()));
    assert(/SeatFunction statusSeatAdjustmentDR/.test(capture.exportText()) && /ComfortFunctionIuK statusSeatAdjustmentDR/.test(capture.exportText()), 'same field from two services is kept separately');
    assert(!/PRIVATE|WBA12345678901234|vehicleVIN|profileName/.test(capture.exportText()));
    assert.strictEqual(safeShape({ driverProfile: 'secret', seatStatus: 1 }, 0), '{seatStatus:1}');
    capture.stop('manual');
    assert(!capture.active && /capture stopped: manual/.test(capture.exportText()));

    reads = [];
    const unmatched = new SeatCapture({ link: { available: true, discover: async () => new Map([[0x53, '0F2150']]), read: async () => { reads.push(1); } }, now: () => ms });
    unmatched.start(); await flush();
    assert.strictEqual(reads.length, 0, 'unknown SPNM variant must not be probed');
    assert(/F150 candidates 0x53=0F2150 0x59=no reply/.test(unmatched.exportText()) && /no D7Fx reads/.test(unmatched.exportText()));

    reads = [];
    const noPositions = { state: 'none', why: 'No unit answered with seat positions (22 D702)', seats: [] };
    const probe = new SeatCapture({
        link: { available: true, discover: async () => new Map([[0x6D, '0F28A0']]), read: async (addr, did) => {
            reads.push([addr, did]);
            return addr === 0x6D ? [0x62, 0xD7, 0x02].concat(Array.from({ length: 16 }, (_, i) => i)) : [0x7F, 0x22, 0x31];
        } }, modules: noPositions, now: () => ms,
    });
    probe.start(); await flush();
    assert.deepStrictEqual(reads, [[0x6D, 0xD702], [0x6E, 0xD702]], 'failed seat discovery gets one read-only probe per usual address');
    assert(/seat module discovery: none \(No unit answered with seat positions/.test(probe.exportText()));
    assert(/F150 seat candidates 0x6D=0F28A0 0x6E=no reply total=1/.test(probe.exportText()));
    assert(/0x6D 22 D702 -> positive 16 data bytes/.test(probe.exportText()));
    assert(/0x6E 22 D702 -> refused NRC 0x31/.test(probe.exportText()));
    assert.strictEqual(noPositions.seats.length, 0, 'capture does not adopt a seat or enable writes');
    ms += 2000; probe.tick(); await flush();
    assert.strictEqual(reads.length, 2, 'seat candidate probe is once per capture');

    reads = [];
    let moving = false;
    const interrupted = new SeatCapture({
        link: { available: true, discover: async () => new Map(), read: async (addr, did) => {
            reads.push([addr, did]); moving = true; return null;
        } }, modules: noPositions, movementBusy: () => moving, now: () => ms,
    });
    interrupted.start(); await flush();
    assert.deepStrictEqual(reads, [[0x6D, 0xD702]], 'seat movement pauses candidate reads');
    moving = false; ms += 2000; interrupted.tick(); await flush();
    assert.deepStrictEqual(reads, [[0x6D, 0xD702], [0x6E, 0xD702]], 'remaining candidate is read after movement');

    reads = [];
    const electric = new SeatCapture({
        link: { available: true, discover: async () => new Map(), read: async (addr, did) => {
            reads.push([addr, did]); return [0x62, 0xD7, 0x0B, 1, 0, 0, 0, 0, 0, 0];
        } }, modules: { state: 'found', seats: [{ addr: 0x6D, pos: [23000], motor: [0], sw: [''] }] }, now: () => ms,
    });
    electric.start(); await flush();
    assert.deepStrictEqual(reads, [[0x6D, 0xD70B]], 'D70B is read only from a found front seat module');
    assert(/22 D70B.*up=pressed/.test(electric.exportText()));
    electric.targetPosition({ available: true, axes: [{ axis: 'SLV', value: 23000 }] });
    assert(/SeatTargetAdjustment getCurrentPosition SLV=23000/.test(electric.exportText()));

    reads = [];
    let resolveOld, count = 0;
    const racing = new SeatCapture({ link: { available: true, discover: () => (++count === 1 ? new Promise((resolve) => { resolveOld = resolve; }) : Promise.resolve(new Map())), read: async () => { reads.push(2); } }, now: () => ms });
    racing.start(); await flush(); racing.stop('manual'); racing.start();
    resolveOld(new Map([[0x53, '0F2140']])); await flush();
    assert.strictEqual(reads.length, 0, 'an earlier session cannot add reads after restart');
    ms += 2000; racing.tick(); await flush();
    assert(/SPNM not identified/.test(racing.exportText()));

    const lines = Array.from({ length: 85 }, (_, i) => ('event ' + i + ' ').padEnd(95, 'x'));
    lines[84] = 'VIN WBA12345678901234';
    const pages = plainTextPages(lines.join('\n'));
    assert(pages.omitted > 0 && pages.parts.length === 10, 'bounded QR export tells the user about older omitted lines');
    assert(pages.parts[0].includes('<VIN>') && !pages.parts.join('').includes('WBA12345678901234'));
    assert(pages.parts[0].includes('event 83') && !pages.parts[0].includes('event 0 '), 'newest events are on QR page 1');
    pages.parts.forEach((s) => {
        assert(/^SEATDIAG \d+\/\d+\n/.test(s));
        assert(Buffer.byteLength(s, 'utf8') <= qr.capacity(15, 'L'));
        qr.encode(Buffer.from(s, 'utf8'), { version: 15, ecl: 'L' });
    });
    const dated = plainTextPages('SEAT CAPTURE UTC 2026-12-10T12:34:56.000Z\n12:34:56Z read');
    assert(/^SEATDIAG 2026-12-10T12:34Z 1\/1\n/.test(dated.parts[0]), 'every scan carries the capture date');
    console.log('seat capture: identity gate, read-only DIDs, privacy, restart race, plain-text QR OK');
})().catch((e) => { console.error(e); process.exitCode = 1; });
