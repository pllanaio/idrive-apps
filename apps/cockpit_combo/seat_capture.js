'use strict';
/**
 * A short, explicit, read-only capture for the Seats tab. The normal app log is not copied into
 * this file: it may contain unrelated vehicle data. All recorded values below are allowlisted.
 *
 * SPNM_VL/VR identification: F150 diagnostic address + SGBD index must BOTH match the published
 * G30/G31 entries before D7F3/D7F5 are read. No diagnostic writes or passive bus sniffing here.
 */
const fs = require('fs');
const path = require('path');

const WINDOW_MS = 120000, POLL_MS = 1200, MAX_LINES = 48;
const SPNM = Object.freeze({ 0x53: ['0F2140'], 0x59: ['0F2140', '0F2150'] });
const hex = (n, w) => Number(n).toString(16).toUpperCase().padStart(w || 2, '0');
const response = (u, did) => Array.isArray(u) && u[0] === 0x62 && u[1] === (did >> 8) && u[2] === (did & 255) ? u.slice(3) : null;
const mask = (s) => String(s).replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, '<VIN>');
const stamp = (ms) => new Date(ms).toISOString().slice(11, 19) + 'Z';
const code = (v, known) => (known[v] || '0x' + hex(v));
const LORDOSE_SWITCH = { 0: 'neutral', 1: 'up', 2: 'down', 4: 'back', 8: 'front', 254: 'not coded', 255: 'invalid' };
const LORDOSE_DIRECTION = { 0: 'stop', 1: 'up', 2: 'down', 4: 'front', 8: 'back', 254: 'not coded', 255: 'invalid' };
const MASSAGE_SWITCH = { 0: 'idle', 1: 'pressed', 255: 'invalid' };
/** Small allowlisted hint about an unknown SOME/IP schema; identifiers and free text never leave RAM. */
function safeShape(v, depth) {
    if (depth > 2) return '...';
    if (typeof v === 'string') return /^(?:LORDOSE|MASSAGE|SITZ|SEAT|AUFRUF|MEMORY|AXIS|MOVE|STOP|START|UP|DOWN|FRONT|BACK)[A-Z0-9_]{0,24}$/.test(v) ? v : '?';
    if (typeof v === 'number') return Number.isInteger(v) && v >= 0 && v <= 255 ? String(v) : '#';
    if (typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return '[' + v.slice(0, 3).map((x) => safeShape(x, depth + 1)).join(',') + (v.length > 3 ? ',...' : '') + ']';
    if (!v || typeof v !== 'object') return '?';
    const keys = Object.keys(v).filter((k) => /seat|switch|position|adjust|motor|axis|status|movement|operation|function|massage|lumbar|lordose|command|action|direction|mode|value|state/i.test(k)
        && !/vin|serial|profile|personal|user|token|credential|secret|pin|name|identifier|id$/i.test(k)).slice(0, 7);
    return '{' + keys.map((k) => k.slice(0, 28) + ':' + safeShape(v[k], depth + 1)).join(',') + '}';
}

class SeatCapture {
    constructor(o) {
        this.link = o.link; this.modules = o.modules; this.now = o.now || Date.now; this.movementBusy = o.movementBusy || (() => false);
        this.file = o.dataDir ? path.join(o.dataDir, 'seat-capture.txt') : null;
        this.lines = []; this.last = {}; this.signalLast = {}; this.active = false; this.busy = false;
        this.started = 0; this.until = 0; this.next = 0; this.spmn = []; this.discovered = false;
        this.dropped = 0; this.sessionDate = ''; this.generation = 0; this.posAt = {}; this.lastSaved = null; this.probeAt = 0; this.seatReadAt = null; this.seatTurn = 0;
        this.seatCandidateNext = 0;
        this.restore();
    }
    restore() {
        if (!this.file) return;
        try {
            const rows = fs.readFileSync(this.file, 'utf8').slice(0, 8000).split('\n').filter(Boolean);
            if (/^SEAT CAPTURE UTC /.test(rows[0] || '')) {
                this.sessionDate = rows.shift();
                const omitted = /; older events omitted: (\d+)/.exec(this.sessionDate);
                if (omitted) { this.dropped = +omitted[1]; this.sessionDate = this.sessionDate.replace(/; older events omitted: \d+$/, ''); }
            }
            this.lines = rows.slice(-MAX_LINES);
        }
        catch (e) { /* first run */ }
    }
    save(force) {
        if (!this.file) return;
        if (!force && this.lastSaved !== null && this.now() - this.lastSaved < 2000) return;
        try { fs.writeFileSync(this.file, mask(this.sessionDate + (this.dropped ? '; older events omitted: ' + this.dropped : '') + '\n' + this.lines.join('\n') + '\n'), 'utf8'); this.lastSaved = this.now(); } catch (e) { /* RAM copy still works */ }
    }
    add(message) {
        if (!this.active) return;
        if (this.now() >= this.until) { this.stop('time limit'); return; }
        const line = stamp(this.now()) + ' ' + mask(message).replace(/[\r\n]/g, ' ').slice(0, 130);
        if (this.lines.length >= MAX_LINES) { this.lines.shift(); this.dropped++; }
        this.lines.push(line); this.save();
    }
    changed(key, message) {
        if (!this.active || this.last[key] === message) return;
        this.last[key] = message; this.add(message);
    }
    start() {
        this.generation++;
        this.active = true; this.started = this.now(); this.until = this.started + WINDOW_MS;
        this.lines = []; this.last = {}; this.signalLast = {}; this.posAt = {}; this.dropped = 0; this.spmn = []; this.discovered = false; this.next = 0; this.lastSaved = null; this.probeAt = 0; this.seatReadAt = null; this.seatTurn = 0;
        this.seatCandidateNext = 0;
        this.sessionDate = 'SEAT CAPTURE UTC ' + new Date(this.started).toISOString();
        this.add('READ-ONLY seat capture started; 120 s maximum');
        this.add('Own UDS reads + selected SeatFunction changes; OEM commands are not sniffed');
        this.add('SPNM D7F3/D7F5 + seat D70B; hold each direction ~8 s');
        this.add('SPNM reads only after exact F150 address/index match');
        if (this.probeSummary) this.changed('probe-status', 'interfaces: ' + this.probeSummary());
        this.tick();
    }
    stop(reason) {
        if (!this.active) return;
        this.generation++;
        // Write the end marker before making the session inactive.
        const line = stamp(this.now()) + ' capture stopped: ' + (reason || 'manual');
        if (this.lines.length >= MAX_LINES) { this.lines.shift(); this.dropped++; }
        this.lines.push(line); this.active = false; this.save(true);
    }
    status() { return this.active ? 'Recording ' + Math.max(0, Math.ceil((this.until - this.now()) / 1000)) + ' s' : this.lines.length ? 'Last capture ready' : 'No capture'; }
    /** Existing read-only SeatFunction watcher feeds this only while a capture is active. */
    signal(name, value, source) {
        if (!this.active) return;
        // Unknown payloads can contain profile data; only field names and an explicitly known enum are retained.
        source = /^(SeatFunction|SeatProxy|ComfortFunction2|ComfortFunctionIuK)$/.test(String(source)) ? source : 'SeatFunction';
        let fingerprint;
        try { fingerprint = JSON.stringify(value); } catch (e) { fingerprint = String(value); }
        const key = source + '.' + name;
        if (this.signalLast[key] === fingerprint) return;
        this.signalLast[key] = fingerprint;
        const msg = source + ' ' + name + ' ' + safeShape(value, 0).slice(0, 82);
        if (this.last['signal-msg-' + key] === msg) return;
        this.last['signal-msg-' + key] = msg;
        this.add(msg);
    }
    targetPosition(state) {
        if (!this.active || !state || !state.available) return;
        const axes = (state.axes || []).slice(0, 8).map((a) => (/^[A-Z]{2,4}$/.test(String(a.axis)) ? a.axis : '?')
            + '=' + (Number.isInteger(a.value) && a.value >= 0 && a.value <= 65535 ? a.value : '-')).join(',');
        this.changed('target-position', 'SeatTargetAdjustment getCurrentPosition ' + axes);
    }
    /** Capture snapshots of the seat modules already polled by the Seats tab. */
    moduleSnapshots() {
        const m = this.modules;
        const why = m && /^No unit answered/.test(m.why || '') ? ' (' + m.why + ')' : '';
        this.changed('module-state', 'seat module discovery: ' + (m ? m.state : 'no diagnostic link') + why);
        if (!m || !Array.isArray(m.seats)) return;
        m.seats.forEach((s) => {
            const a = '0x' + hex(s.addr);
            if (s.pos && s.pos.length && (!this.posAt[a] || this.now() - this.posAt[a] >= 5000)) {
                this.posAt[a] = this.now();
                this.changed(a + '-pos', a + ' D702 positions ' + s.pos.map((v) => v == null ? '-' : v).join(','));
            }
            if (s.motor && s.motor.length) this.changed(a + '-motor', a + ' D708 motors ' + s.motor.map((v) => v == null ? '-' : v).join(','));
            if (s.sw && s.sw.length) this.changed(a + '-switch', a + ' D712 switches ' + s.sw.map((v) => v || '.').join(''));
        });
    }
    tick() {
        if (!this.active) return;
        if (this.now() >= this.until) { this.stop('time limit'); return; }
        this.moduleSnapshots();
        if (this.probeSummary && (!this.probeAt || this.now() - this.probeAt >= 5000)) {
            this.probeAt = this.now();
            this.changed('probe-status', 'interfaces: ' + this.probeSummary());
        }
        if (this.movementBusy()) {
            this.changed('diag-pause', 'SPNM reads paused during app seat movement');
            return;
        }
        if (this.last['diag-pause'] === 'SPNM reads paused during app seat movement') this.changed('diag-pause', 'SPNM reads resumed');
        if (!this.link || !this.link.available) {
            this.changed('link', 'diagnostic link unavailable; no SPNM reads');
            return;
        }
        if (this.last.link === 'diagnostic link unavailable; no SPNM reads') this.changed('link', 'diagnostic link available');
        if (this.busy || this.now() < this.next) return;
        this.next = this.now() + POLL_MS;
        this.busy = true;
        const generation = this.generation;
        Promise.resolve().then(async () => {
            if (!this.discovered) {
                const units = await this.link.discover();
                if (!this.active || generation !== this.generation) return;
                if (!units) throw new Error('F150 discovery returned no result');
                this.discovered = true;
                this.add('F150 candidates ' + [0x53, 0x59].map((addr) => '0x' + hex(addr) + '=' + (units.has(addr) ? (units.get(addr) || 'refused') : 'no reply')).join(' '));
                this.add('F150 seat candidates ' + [0x6D, 0x6E].map((addr) => '0x' + hex(addr) + '=' + (units.has(addr) ? (units.get(addr) || 'refused') : 'no reply')).join(' ') + ' total=' + units.size);
                this.spmn = Array.from(units || []).filter(([addr, index]) => SPNM[addr] && SPNM[addr].includes(String(index).toUpperCase())).map(([addr, index]) => ({ addr, index }));
                this.add(this.spmn.length ? 'SPNM identified ' + this.spmn.map((x) => '0x' + hex(x.addr) + '/' + x.index).join(' ') : 'SPNM not identified by F150; no D7Fx reads');
            }
            for (const { addr } of this.spmn) {
                if (!this.active || generation !== this.generation) break;
                for (const did of [0xD7F3, 0xD7F5]) {
                    if (!this.active || generation !== this.generation) break;
                    if (this.movementBusy()) { this.changed('diag-pause', 'SPNM reads paused during app seat movement'); break; }
                    if (this.link.silent && this.link.wake && this.link.silent(addr)) this.link.wake(addr);
                    const u = await this.link.read(addr, did, 800).catch(() => null);
                    if (!this.active || generation !== this.generation) break;
                    const d = response(u, did);
                    const a = '0x' + hex(addr) + ' 22 ' + hex(did, 4);
                    if (d && d.length >= (did === 0xD7F3 ? 3 : 2)) {
                        const raw = d.slice(0, did === 0xD7F3 ? 3 : 2).map((v) => hex(v)).join(' ');
                        const parsed = did === 0xD7F3 ? 'switch=' + code(d[0], LORDOSE_SWITCH) + ' source=' + (d[1] === 0 ? 'direct' : d[1] === 1 ? 'bus' : '0x' + hex(d[1])) + ' massageSwitch=' + code(d[2], MASSAGE_SWITCH)
                            : 'on=' + (d[0] === 0 ? 'no' : d[0] === 1 ? 'yes' : '0x' + hex(d[0])) + ' direction=' + code(d[1], LORDOSE_DIRECTION);
                        this.changed(a, a + ' -> ' + raw + ' (' + parsed + ')');
                    } else this.changed(a, a + ' -> ' + (u && u[0] === 0x7F ? 'refused NRC 0x' + hex(u[2]) : 'no valid reply'));
                }
            }
            // When the Seats tab found no D702 seat positions, sample the usual front seat
            // addresses once. A missing functional F150 reply does not rule out a physical read.
            // This is diagnostic evidence only; it never adopts a module or enables seat writes.
            if (this.seatCandidateNext < 2 && this.modules && this.modules.state === 'none') {
                const addresses = [0x6D, 0x6E];
                while (this.seatCandidateNext < addresses.length) {
                    if (!this.active || generation !== this.generation || this.movementBusy()) break;
                    const addr = addresses[this.seatCandidateNext];
                    if (this.link.silent && this.link.wake && this.link.silent(addr)) this.link.wake(addr);
                    let u, failed = false;
                    try { u = await this.link.read(addr, 0xD702, 1500); } catch (e) { failed = true; }
                    if (!this.active || generation !== this.generation) break;
                    this.seatCandidateNext++;
                    const d = response(u, 0xD702), a = '0x' + hex(addr) + ' 22 D702';
                    if (d) this.add(a + ' -> positive ' + d.length + ' data bytes ' + d.slice(0, 16).map((v) => hex(v)).join(' '));
                    else if (Array.isArray(u) && u.length >= 3 && u[0] === 0x7F && u[1] === 0x22) this.add(a + ' -> refused NRC 0x' + hex(u[2]));
                    else this.add(a + ' -> ' + (failed ? 'read error' : u === undefined ? 'not sent' : u === null ? 'no reply' : 'unexpected reply'));
                }
            }
            // FAS_G11/BFS_G11 D70B is a read of four lumbar switch directions. Poll only modules
            // already identified by the Seats tab's D702 reply, and at most one every 2.4 s.
            const seats = this.modules && this.modules.seats ? this.modules.seats.filter((s) => s.addr === 0x6D || s.addr === 0x6E) : [];
            if (this.active && generation === this.generation && !this.movementBusy() && seats.length && (this.seatReadAt === null || this.now() - this.seatReadAt >= 2400)) {
                const s = seats[this.seatTurn++ % seats.length], addr = s.addr, did = 0xD70B;
                this.seatReadAt = this.now();
                const u = await this.link.read(addr, did, 800).catch(() => null);
                if (!this.active || generation !== this.generation) return;
                const d = response(u, did), a = '0x' + hex(addr) + ' 22 D70B';
                if (d && d.length >= 4) {
                    const raw = d.slice(0, 7).map((v) => hex(v)).join(' ');
                    this.changed(a, a + ' -> ' + raw + ' (up=' + code(d[0], { 0: 'off', 1: 'pressed', 2: 'not coded', 255: 'invalid' })
                        + ' down=' + code(d[1], { 0: 'off', 1: 'pressed', 2: 'not coded', 255: 'invalid' })
                        + ' front=' + code(d[2], { 0: 'off', 1: 'pressed', 2: 'not coded', 255: 'invalid' })
                        + ' back=' + code(d[3], { 0: 'off', 1: 'pressed', 2: 'not coded', 255: 'invalid' }) + ')');
                } else this.changed(a, a + ' -> ' + (u && u[0] === 0x7F ? 'refused NRC 0x' + hex(u[2]) : 'no valid reply'));
            }
        }).catch((e) => {
            if (this.active && generation === this.generation) {
                this.discovered = false; this.next = this.now() + 5000;
                this.add('SPNM read failed; retry in 5 s: ' + mask(String(e && e.message || e)).slice(0, 50));
            }
        })
            .then(() => { this.busy = false; });
    }
    exportText() {
        const lines = this.lines.length ? this.lines.slice() : ['No seat capture yet. Use Record in the Seats tab.'];
        if (this.dropped) lines.push('Older captured events omitted: ' + this.dropped);
        return mask((this.sessionDate ? this.sessionDate + '\n' : '') + lines.join('\n'));
    }
}

module.exports = { SeatCapture, SPNM, WINDOW_MS, response, mask, safeShape };
