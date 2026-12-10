'use strict';
/**
 * A deliberately separate lumbar wave controller. The seat motor DID D708 does not
 * expose lumbar adjustment. A car-specific, verified actuator must be supplied;
 * without one the feature remains unavailable and sends no diagnostic writes.
 *
 * Actuator contract: verified === true, supports(addr) -> true for a tested seat,
 * read(addr) -> { position, min, max },
 * moveTo(addr, position) -> Promise, stop(addr) -> Promise, interrupted(addr)
 * -> false while no original switch is pressed. Position and limits must share
 * one monotonic unit. moveTo must monitor the switch and stop on failure.
 */
const LEVELS = Object.freeze([
    Object.freeze({ name: 'Gentle', travel: 0.04, restMs: 1800 }),
    Object.freeze({ name: 'Medium', travel: 0.07, restMs: 1300 }),
    Object.freeze({ name: 'Firm', travel: 0.10, restMs: 900 })
]);
const MAX_KMH = 2, MAX_MS = 5 * 60 * 1000, MAX_CYCLES = 36;
const READ_MS = 1500, MOVE_MS = 4000, CHECK_MS = 100, SPEED_FRESH_MS = 3000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function limited(promise, ms, label) {
    let timer;
    return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out')), ms); })
    ]).then((value) => { clearTimeout(timer); return value; }, (e) => { clearTimeout(timer); throw e; });
}
function validPosition(p) {
    return p && Number.isFinite(p.position) && Number.isFinite(p.min) && Number.isFinite(p.max)
        && p.max - p.min > 0 && p.position >= p.min && p.position <= p.max;
}

class LumbarWave {
    constructor(o) {
        this.actuator = o.actuator || null;
        this.values = o.values || { live: {} };
        this.movementBusy = o.movementBusy || (() => false);
        this.quietOthers = o.quietOthers || null;
        this.log = o.log || { info() {}, warn() {}, error() {} };
        this.now = o.now || Date.now;
        this.sleep = o.sleep || delay;
        this.run = null;
        this.last = null;
    }
    available(addr) {
        const a = this.actuator;
        if (!(a && a.verified === true && typeof a.read === 'function'
            && typeof a.moveTo === 'function' && typeof a.stop === 'function'
            && typeof a.interrupted === 'function'
            && typeof a.supports === 'function')) return false;
        try { return a.supports(addr) === true; } catch (e) { return false; }
    }
    blocked(addr) {
        if (!this.available(addr)) return 'No verified lumbar actuator';
        if (this.run || this.movementBusy()) return 'Another seat movement is running';
        const live = this.values.live || {}, speed = live.speed;
        if (!Number.isFinite(speed)) return 'No speed from the car yet';
        if (!Number.isFinite(live.speedT) || this.now() - live.speedT > SPEED_FRESH_MS) return 'No recent speed from the car';
        if (speed > MAX_KMH) return 'Only while the car stands still';
        return null;
    }
    reason(run) {
        if (run.end) return run.end;
        const live = this.values.live || {}, speed = live.speed;
        if (!Number.isFinite(speed) || speed > MAX_KMH) return 'The car moved or speed was lost';
        if (!Number.isFinite(live.speedT) || this.now() - live.speedT > SPEED_FRESH_MS) return 'Speed signal was lost';
        try { if (this.actuator.interrupted(run.addr) !== false) return 'The seat switch was used'; }
        catch (e) { return 'Seat switch status was lost'; }
        if (this.movementBusy()) return 'Another seat movement started';
        if (this.now() - run.t0 >= MAX_MS) return 'Five minute limit reached';
        return null;
    }
    check(run) { const why = this.reason(run); if (why) throw new Error(why); }
    async pause(run, ms) {
        for (let left = ms; left > 0; left -= CHECK_MS) {
            this.check(run);
            await this.sleep(Math.min(CHECK_MS, left));
        }
        this.check(run);
    }
    async move(run, target, tolerance) {
        this.check(run);
        await limited(this.actuator.moveTo(run.addr, target), MOVE_MS, 'Lumbar movement');
        this.check(run);
        const after = await limited(this.actuator.read(run.addr), READ_MS, 'Lumbar feedback');
        if (!validPosition(after) || Math.abs(after.position - target) > tolerance) throw new Error('Lumbar position was not confirmed');
    }
    async start(addr, level = 0) {
        const why = this.blocked(addr);
        if (why) { this.last = { addr, ok: false, why }; return this.last; }
        if (!Number.isInteger(level) || !LEVELS[level]) { this.last = { addr, ok: false, why: 'Invalid intensity' }; return this.last; }
        const run = this.run = { addr, level, t0: this.now(), end: null, cycles: 0 };
        // A moveTo() can take seconds. Watch independently so speed loss, motion or a switch press sends STOP at once.
        const watchdog = setInterval(() => {
            if (run.end) return;
            const reason = this.reason(run);
            if (reason) this.stop(reason);
        }, CHECK_MS);
        if (watchdog.unref) watchdog.unref();
        let result;
        try {
            if (this.quietOthers) await limited(this.quietOthers(true), 2000, 'Diagnostic link pause');
            this.check(run);
            const start = await limited(this.actuator.read(addr), READ_MS, 'Lumbar feedback');
            if (!validPosition(start)) throw new Error('Lumbar position or limits are unavailable');
            const span = start.max - start.min;
            const margin = span * 0.05, amplitude = span * LEVELS[level].travel;
            const lo = Math.max(start.min + margin, start.position - amplitude);
            const hi = Math.min(start.max - margin, start.position + amplitude);
            if (hi - lo < amplitude) throw new Error('Not enough room around the current lumbar setting');
            const tolerance = span * 0.025;
            while (run.cycles < MAX_CYCLES && this.now() - run.t0 < MAX_MS) {
                await this.move(run, hi, tolerance);
                await this.pause(run, LEVELS[level].restMs);
                await this.move(run, lo, tolerance);
                await this.pause(run, LEVELS[level].restMs);
                run.cycles++;
            }
            this.check(run);
            await this.move(run, start.position, tolerance);
            result = { addr, ok: true, why: 'Finished', cycles: run.cycles };
        } catch (e) {
            result = { addr, ok: false, why: String(e && e.message || e), cycles: run.cycles };
        } finally {
            clearInterval(watchdog);
            try { await limited(this.actuator.stop(addr), MOVE_MS, 'Lumbar stop'); }
            catch (e) {
                result = { addr, ok: false, why: 'STOP not confirmed: ' + (e && e.message || e), cycles: run.cycles };
                this.log.error('lumbar wave: STOP not confirmed for 0x' + addr.toString(16).toUpperCase() + ': ' + (e && e.message || e));
            }
            if (this.quietOthers) {
                try { await limited(this.quietOthers(false), 2000, 'Diagnostic link resume'); }
                catch (e) { this.log.warn('lumbar wave: diagnostic link resume not confirmed: ' + (e && e.message || e)); }
            }
            this.run = null;
        }
        this.last = result;
        this.log.info('lumbar wave: seat 0x' + addr.toString(16).toUpperCase() + ' ' + (result.ok ? 'finished' : 'stopped: ' + result.why));
        return result;
    }
    stop(why = 'Stopped') {
        if (!this.run) return Promise.resolve();
        const addr = this.run.addr;
        this.run.end = why;
        // A stop is sent immediately, even while moveTo is still awaiting a reply.
        return Promise.resolve().then(() => this.actuator.stop(addr)).catch((e) => this.log.error('lumbar wave: STOP not confirmed: ' + (e && e.message || e)));
    }
}

module.exports = { LumbarWave, LEVELS, MAX_KMH, MAX_MS };
