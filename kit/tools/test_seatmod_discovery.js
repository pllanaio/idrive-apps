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
    let r = await find(new Map([[0x10, '000F01'], [0x6D, '0F21F0']]), (addr, attempt) => {
        assert.strictEqual(addr, 0x6D, 'unrelated ECU is skipped once a seat answers');
        return attempt === 1 ? null : valid;
    });
    assert.strictEqual(r.modules.state, 'found');
    assert.deepStrictEqual(r.modules.seats.map((s) => s.addr), [0x6D]);
    assert.deepStrictEqual(r.calls, [
        { addr: 0x6D, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x6D, did: 0xD702, timeoutMs: 1500 },
    ], 'a null answer from a discovered front seat gets one bounded retry');
    assert(/seat candidate 0x6D 22 D702: positive 22 data bytes after one retry/.test(r.logs));

    r = await find(new Map([[0x10, '000F01'], [0x6D, '0F21F0']]), (addr) =>
        addr === 0x6D ? [0x7F, 0x22, 0x31] : null);
    assert.strictEqual(r.modules.state, 'none');
    assert.deepStrictEqual(r.calls, [
        { addr: 0x6D, did: 0xD702, timeoutMs: 1500 },
        { addr: 0x10, did: 0xD702, timeoutMs: 800 },
    ], 'NRC is not retried; other ECUs keep their original timeout and null handling');
    assert(/seat candidate 0x6D 22 D702: refused NRC 0x31/.test(r.logs));
    assert(/seat candidates F150: 0x6D 0F21F0, 0x6E no reply/.test(r.logs));
    assert(/22 D702/.test(r.modules.why) && /Record 2 min.*Copy QR log/.test(r.modules.why));

    r = await find(new Map([[0x6E, '0F21F0']]), () => [0x62, 0xD7, 0x02].concat(...positions.slice(0, 6).map(be)));
    assert.strictEqual(r.modules.state, 'none', 'fewer than eight counters are not enough to identify a seat module');
    assert.strictEqual(r.calls.length, 1, 'a positive but short response is not a timeout');
    assert(/seat candidate 0x6E 22 D702: positive 12 data bytes/.test(r.logs));
    process.stdout.write('seat module discovery: passed\n');
})().catch((e) => { process.stderr.write((e && e.stack || e) + '\n'); process.exitCode = 1; });
