'use strict';
const assert = require('assert');
const { LumbarWave } = require('../../apps/cockpit_combo/lumbar_wave');

async function main() {
    const absent = new LumbarWave({ values: { live: { speed: 0, speedT: Date.now() } } });
    assert.strictEqual(absent.available(0x6D), false);
    assert.ok(/No verified lumbar actuator/.test((await absent.start(0x6D, 0)).why));

    async function oneLevel(level) {
        let position = 50, stops = 0, wave, moves = [];
        const values = { live: { speed: 0, speedT: Date.now() } };
        const actuator = {
            verified: true, supports: (addr) => addr === 0x6D,
            interrupted: () => false,
            read: async () => ({ position, min: 0, max: 100 }),
            moveTo: async (addr, next) => {
                assert.strictEqual(addr, 0x6D);
                moves.push(next); position = next;
                if (moves.length === 2) await wave.stop('Test stop');
            },
            stop: async () => { stops++; }
        };
        wave = new LumbarWave({ actuator, values, sleep: async () => {} });
        assert.strictEqual(wave.available(0x6E), false);
        assert.ok(/No verified lumbar actuator/.test((await wave.start(0x6E, level)).why));
        const result = await wave.start(0x6D, level);
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.why, 'Test stop');
        assert.strictEqual(moves.length, 2);
        assert.ok(stops >= 1);
        return Math.abs(moves[0] - moves[1]);
    }
    assert.ok(await oneLevel(2) > await oneLevel(0), 'Firm must travel farther than Gentle');

    let position = 50, moves = 0, stops = 0;
    const values = { live: { speed: 0, speedT: Date.now() } };
    const actuator = {
        verified: true, supports: () => true,
        interrupted: () => false,
        read: async () => ({ position, min: 0, max: 100 }),
        moveTo: async (_, target) => { moves++; position = target; values.live.speed = 8; },
        stop: async () => { stops++; }
    };
    const wave = new LumbarWave({ actuator, values, sleep: async () => {} });
    const result = await wave.start(0x6D, 0);
    assert.strictEqual(result.ok, false);
    assert.ok(/car moved/.test(result.why));
    assert.strictEqual(moves, 1, 'No second movement after vehicle starts moving');
    assert.ok(stops >= 1, 'STOP must be sent after abort');

    // Speed changes while moveTo is still pending: the independent watchdog must send STOP.
    let unblock, emergencyStops = 0;
    const moving = { live: { speed: 0, speedT: Date.now() } };
    const pending = new LumbarWave({
        values: moving,
        actuator: {
            verified: true, supports: () => true, interrupted: () => false,
            read: async () => ({ position: 50, min: 0, max: 100 }),
            moveTo: () => new Promise((resolve) => { unblock = resolve; }),
            stop: async () => { emergencyStops++; if (unblock) unblock(); }
        },
        sleep: async () => {}
    });
    const running = pending.start(0x6D, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    moving.live.speed = 8;
    const pendingResult = await running;
    assert.strictEqual(pendingResult.ok, false);
    assert.ok(/car moved/.test(pendingResult.why));
    assert.ok(emergencyStops >= 1, 'Watchdog must STOP while moveTo is pending');
    const stale = new LumbarWave({ actuator, values: { live: { speed: 0, speedT: Date.now() - 4000 } } });
    assert.ok(/No recent speed/.test((await stale.start(0x6D, 0)).why), 'Stale speed must block start');
    console.log('Lumbar wave safety tests passed');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
