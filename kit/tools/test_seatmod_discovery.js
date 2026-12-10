'use strict';
// Seat discovery through a fake read-only link; no car or diagnostic writes.
const assert = require('assert');
const path = require('path');
const Module = require('module');

const root = path.join(__dirname, '..', '..');
const seatFile = path.join(root, 'apps', 'cockpit_combo', 'seatmod.js');
const diagFile = path.join(root, 'kit', 'runtime', 'diag.js');
const originalLoad = Module._load;
let SeatModules;
try {
    // At package time ./kit/diag is placed beside the app; in this source checkout it lives in kit/runtime.
    Module._load = function (request, parent, isMain) {
        if (request === './kit/diag' && parent && parent.filename === seatFile) return originalLoad.call(this, diagFile, parent, isMain);
        return originalLoad.call(this, request, parent, isMain);
    };
    ({ SeatModules } = require(seatFile));
} finally { Module._load = originalLoad; }

const be = (n) => [n >> 8, n & 255];
const positions = [33113, 32410, 32390, 32861, 32758, 32768, 32768, 32768, 0, 0, 0];
const valid = [0x62, 0xD7, 0x02].concat(...positions.map(be));
const valid16 = [0x62, 0xD7, 0x02].concat(...positions.slice(0, 8).map(be));
const short = [0x62, 0xD7, 0x02].concat(...positions.slice(0, 6).map(be));
const implausible = [0x62, 0xD7, 0x02].concat(...[33113, 32410, 32390, 32861, 65535, 65535, 65535, 65535].map(be));
const nrc = [0x7F, 0x22, 0x31];

async function find(units, answer) {
    const calls = [], logs = [];
    const link = {
        available: true,
        discover: async () => units,
        read: async (addr, did, timeoutMs) => {
            calls.push({ addr, did, timeoutMs });
            return answer(addr, calls.filter((c) => c.addr === addr).length);
        },
    };
    const log = { info: (s) => logs.push(s), warn: (s) => logs.push(s) };
    const modules = new SeatModules({ link, log, now: () => 1e6, values: { live: {} } });
    await modules.find();
    return { modules, calls, logs: logs.join('\n') };
}

(async () => {
    // The F150 scan saw another ECU but missed both usual seat addresses. A direct D702 read recovers 0x6D.
    let r = await find(new Map([[0x10, '000F01']]), (addr, attempt) =>
        addr === 0x6D ? attempt === 1 ? null : valid16 : nrc);
    assert.strictEqual(r.modules.state, 'found');
    assert.deepStrictEqual(r.modules.seats.map((s) => s.addr), [0x6D]);
    assert.deepStrictEqual(r.calls, [
        { addr: 0x6D, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x6D, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x6E, did: 0xD702, timeoutMs: 1500 },
    ], 'missing usual addresses are probed once each, with one bounded retry only for null');
    assert(/seat candidate 0x6D 22 D702: positive 16 data bytes after one retry \(direct, plausible\)/.test(r.logs));
    assert(!r.calls.some((c) => c.addr === 0x10), 'unrelated ECU is skipped once a seat answers');
    assert.strictEqual(r.modules.seats[0].index, '', 'the missing F150 identity is not invented');

    r = await find(new Map([[0x10, '000F01']]), (addr) => addr === 0x10 ? nrc : null);
    assert.strictEqual(r.modules.state, 'none');
    assert.deepStrictEqual(r.calls, [
        { addr: 0x6D, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x6D, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x6E, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x6E, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x10, did: 0xD702, timeoutMs: 800 },
    ], 'missing seats get bounded null retries; other ECUs keep the original timeout');
    assert(/seat candidates F150: 0x6D no reply, 0x6E no reply/.test(r.logs));
    assert(/22 D702/.test(r.modules.why) && /Record 2 min.*Copy seat QR/.test(r.modules.why));

    r = await find(new Map([[0x10, '000F01']]), () => nrc);
    assert.strictEqual(r.modules.state, 'none');
    assert.deepStrictEqual(r.calls.map((c) => c.addr), [0x6D, 0x6E, 0x10], 'NRC does not trigger a retry');
    assert(/seat candidate 0x6D 22 D702: refused NRC 0x31 \(direct\)/.test(r.logs));

    r = await find(new Map([[0x6D, '0F21F0'], [0x6E, '0F21F0']]), () => valid);
    assert.deepStrictEqual(r.modules.seats.map((s) => s.addr), [0x6D, 0x6E]);
    assert.deepStrictEqual(r.calls.map((c) => c.addr), [0x6D, 0x6E], 'listed seat addresses are read once, not again as missing candidates');
    assert.deepStrictEqual(r.modules.seats.map((s) => s.index), ['0F21F0', '0F21F0']);

    for (const [reply, length, label] of [[short, 12, 'short'], [implausible, 16, 'implausible']]) {
        r = await find(new Map([[0x10, '000F01']]), (addr) => addr === 0x6D ? reply : nrc);
        assert.strictEqual(r.modules.state, 'none', label + ' direct payload must not identify a seat');
        assert.deepStrictEqual(r.calls.map((c) => c.addr), [0x6D, 0x6E, 0x10], label + ' positive response is not retried');
        assert(new RegExp('seat candidate 0x6D 22 D702: positive ' + length + ' data bytes \\(direct, implausible\\)').test(r.logs));
    }
    r = await find(new Map([[0x6D, '']]), (addr) => addr === 0x6D ? implausible : nrc);
    assert.strictEqual(r.modules.state, 'none', 'an F150 refusal is not a verified seat identity');

    // Easy entry's direct adoption has the same conservative guard as discovery without F150.
    const calls = [];
    const link = { available: true, read: async (addr, did) => { calls.push([addr, did]); return implausible; } };
    const modules = new SeatModules({ link, log: { info() {}, warn() {} }, now: () => 1e6, values: { live: {} } });
    assert.strictEqual(await modules.adopt(0x6D), null);
    link.read = async (addr, did) => { calls.push([addr, did]); return valid16; };
    assert.strictEqual((await modules.adopt(0x6D)).addr, 0x6D);
    assert.strictEqual(calls.length, 2);

    r = await find(new Map(), () => { throw new Error('an empty F150 scan must retain the existing early return'); });
    assert.strictEqual(r.modules.state, 'none');
    assert.strictEqual(r.calls.length, 0);
    process.stdout.write('seat module discovery: passed\n');
})().catch((e) => { process.stderr.write((e && e.stack || e) + '\n'); process.exitCode = 1; });
