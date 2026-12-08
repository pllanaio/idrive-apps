'use strict';
/**
 * localtime.js - the car's local time for what an app shows (Cockpit 3.1.2). The head unit's own clock runs on UTC, so
 * a Date's local hours there are UTC: Cockpit's Trips tab showed a 13:29 start as 12:29 in Poland.
 *
 * The offset from UTC comes from the head unit's AutoTime.current (the local date and time as the HMI shows them):
 * that time less the UTC time now, to the nearest 15 minutes, at most 14 h either way. It is kept in localtime.json in
 * the app's data folder, so the times are local from the start, before the car sends it again. Without one (a car that
 * doesn't offer AutoTime to apps, before the first reading): the head unit's own time zone, UTC on the car.
 *
 *   const lt = new LocalTime({ dataDir, log, now })
 *   lt.fromLocal({ date: { day, month, year }, time: { hour, minute, second } })   AutoTime.current as it comes
 *   lt.offsetMs(ms)      the offset now (ms)
 *   lt.at(ms)            a Date whose getUTC* parts are the local time of ms
 *
 * A second source (Cockpit 3.3.0, after robertnisipeanu/idrive-apps carclock.js): the instrument cluster's own clock,
 * KombiIF statusShowTimeDate, for a car whose HMI doesn't offer AutoTime to apps. Its statusDisplayClockTimeDate is odd
 * while the cluster shows the time (15: not filled in); then displayHour:displayMinute(:displaySecond) less the UTC time
 * of day is the offset, to the nearest 15 minutes, taken as -9:45 h to +14 h (a clock alone can't tell +12 h from -12 h:
 * an offset of -10 to -12 h is only kept when the AutoTime, with its date, gave it first).
 *
 *   lt.fromCluster({ statusDisplayClockTimeDate, displayHour, displayMinute, displaySecond })   statusShowTimeDate
 *
 * The app that watches AutoTime makes one and feeds it; others in the same app (logupload.js) read the kept offset with
 * new LocalTime({ dataDir }) as they need it.
 */
const fs = require('fs');
const path = require('path');

const STEP_MS = 15 * 60000, MAX_MS = 14 * 3600000, DAY_MS = 24 * 3600000;

class LocalTime {
    constructor(o) {
        o = o || {};
        this.log = o.log || { info() {}, warn() {} };
        this.now = o.now || Date.now;
        this.file = o.dataDir ? path.join(o.dataDir, 'localtime.json') : null;
        this.off = null;
        if (this.file) {
            try {
                const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                if (d && typeof d.offsetMs === 'number' && Math.abs(d.offsetMs) <= MAX_MS) this.off = d.offsetMs;
            } catch (e) { /* none yet */ }
        }
    }

    /** AutoTime.current: { date: { day, month, year }, time: { hour, minute, second } }. Returns the offset taken, or null. */
    fromLocal(v) {
        const d = v && v.date, t = v && v.time;
        const n = (x) => (typeof x === 'number' && isFinite(x) ? x : NaN);
        const y = n(d && d.year), mo = n(d && d.month), da = n(d && d.day), h = n(t && t.hour), mi = n(t && t.minute), s = n(t && t.second);
        if (!(y >= 2000 && y < 2200 && mo >= 1 && mo <= 12 && da >= 1 && da <= 31 && h >= 0 && h < 24 && mi >= 0 && mi < 60)) return null;
        const local = Date.UTC(y, mo - 1, da, h, mi, s >= 0 && s < 60 ? s : 0);
        const off = Math.round((local - this.now()) / STEP_MS) * STEP_MS;
        if (Math.abs(off) > MAX_MS) { this.log.warn('local time: ' + JSON.stringify(v) + ' is ' + Math.round(off / 60000) + ' min from UTC: not taken'); return null; }
        return this._take(off, 'AutoTime');
    }

    /** KombiIF statusShowTimeDate: the cluster's clock, a time of day only. Returns the offset taken, or null. */
    fromCluster(v) {
        const st = v && v.statusDisplayClockTimeDate;
        if (typeof st !== 'number' || st === 15 || st % 2 !== 1) return null;
        const h = v.displayHour, mi = v.displayMinute, s = v.displaySecond;
        if (!(typeof h === 'number' && h >= 0 && h < 24 && typeof mi === 'number' && mi >= 0 && mi < 60)) return null;
        const tod = ((h * 60 + mi) * 60 + (typeof s === 'number' && s >= 0 && s < 60 ? s : 0)) * 1000;
        const diff = ((tod - this.now()) % DAY_MS + DAY_MS) % DAY_MS;
        let m = Math.round(diff / STEP_MS) * 15 % 1440;
        if (m > 840) m -= 1440;
        // +10..+14 h and -14..-10 h read the same on a clock: the kept offset (AutoTime's, which has the date) settles it
        else if (m >= 600 && this.off === (m - 1440) * 60000) m -= 1440;
        return this._take(m * 60000, 'cluster');
    }

    _take(off, from) {
        if (off !== this.off) {
            this.log.info('local time (' + from + '): UTC' + fmt(off) + (this.off === null ? '' : ' (was UTC' + fmt(this.off) + ')'));
            this.off = off;
            if (this.file) { try { fs.writeFileSync(this.file, JSON.stringify({ offsetMs: off })); } catch (e) { this.log.warn('local time: ' + e.message); } }
        }
        return off;
    }

    /** The offset from UTC (ms): the car's, else the head unit's own time zone at ms. */
    offsetMs(ms) { return this.off !== null ? this.off : -new Date(ms == null ? this.now() : ms).getTimezoneOffset() * 60000; }
    /** A Date whose getUTC* parts read the local time of ms. */
    at(ms) { return new Date(ms + this.offsetMs(ms)); }
}

function fmt(off) {
    const m = Math.round(off / 60000), a = Math.abs(m);
    return (m < 0 ? '-' : '+') + Math.floor(a / 60) + (a % 60 ? ':' + String(a % 60).padStart(2, '0') : '');
}

module.exports = { LocalTime };
