'use strict';
/**
 * logupload.js - the app's log sent to a GitHub repository of the owner's, when the app asks (Cockpit: as the car
 * stops), for an app whose owner switched it on. Nothing is sent unless the app's setting is on AND the owner gave it a
 * repository: signed in with GitHub from a phone (ghauth.js: the app's GitHub App, no file needed), or upload.json in
 * the app's data folder, which only someone with SSH puts there (it wins over a sign-in):
 *
 *   { "repo": "owner/name", "token": "github_pat_...", "branch": "main", "dir": "logs" }   (branch, dir optional)
 *
 * The token: a fine-grained one for that repository alone, "Contents: read and write". A private repository: the log
 * names the car's state, odometer and times. The token is never logged or shown.
 *
 * The head unit's apps reach the internet through the MGU Store's mgu-uplink (a USB modem, a tethered phone, Wi-Fi):
 * its lease (data/uplink.json, else /run/mgu-uplink/lease.json) names the DNS servers to ask, as the unit's own resolver
 * does not reach out. No lease: offline, the lines wait for the next try.
 *
 * Each upload is one new file, <dir>/<app>/<YYYY-MM>/<first line's time>-<version>.log, of the lines since the last one
 * sent (upload-state.json keeps that line's time), with a VIN masked as the QR log does.
 *
 *   const up = new LogUpload({ file, dataDir, app, version, log, enabled: () => bool })   up.auth = a GitHubAuth (or none)
 *   up.http(req)     a request over the uplink ({ method, host, path, headers, body } -> { status, text }), for ghauth.js
 *   up.send(why)     a try now (a Promise: 'sent' | 'off' | 'nothing' | 'no config' | 'offline' | 'failed' | 'busy')
 *   up.status()      one line for the settings row
 *
 * 3.1.6: `also`, other logs on the unit sent with the app's own, each under <dir>/<name>/ (app.json "logUpload":
 * { "also": [...] }; Cockpit: Maps on cluster's):
 *   { name, file }          a text log whose lines start with a time (ISO, or "YYYY-MM-DD HH:MM:SS.mmm"): its new
 *                           lines, as the app's own (<dir>/<name>/<YYYY-MM>/<first line's time>.log)
 *   { name, dir, match }    the files in dir whose names match (a RegExp source): each new one sent once, whole, as it
 *                           is (<dir>/<name>/<its name>; a .log or .txt with a VIN masked), MAX_FILE at most
 * A file's path may hold `*` for a whole folder name (3.1.7: another app's data folder, named after its user id): the
 * newest file that matches.
 * One that cannot be read (not there, no permission) is passed over: the reason logged once.
 */
const fs = require('fs');
const path = require('path');
const { LocalTime } = require('./localtime');
// (https and dns are loaded at the first upload: an app that never sends pays nothing for them)

const LEASES = ['/run/mgu-uplink/lease.json'];
const TIMEOUT_MS = 30000, MAX_BYTES = 900 * 1024, CONFIG_MS = 5000;
const TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z) /;
// another log's line time: ISO, or the C tools' "YYYY-MM-DD HH:MM:SS.mmm" (compared as text within one file)
const ANY_TS = /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d\.\d+Z?) /;
const MAX_FILE = 4 * 1048576, KEEP_NAMES = 40;

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } }

/** The log's lines newer than `after` (an ISO time, '' = all), the rotated file's first. Lines without a time (a stack's)
 *  go with the line before. */
function newLines(file, after, ts) {
    const TSX = ts || TS;
    const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } };
    const cur = read(file), first = TSX.exec(cur);
    // the rotated file is older than the current one's first line: read only when that line is still to be sent
    const texts = first && first[1] <= after ? [cur] : [read(file + '.1'), cur];
    const out = [];
    let keep = false;
    texts.forEach((text) => {
        text.split('\n').forEach((l) => {
            if (!l) return;
            const m = TSX.exec(l);
            if (m) keep = m[1] > after;
            if (keep) out.push(l);
        });
    });
    return out;
}

/** The newest lines that fit in max bytes (the start of a long backlog left out). */
function fit(lines, max) {
    let n = 0, i = lines.length;
    while (i > 0 && n + Buffer.byteLength(lines[i - 1]) + 1 <= max) n += Buffer.byteLength(lines[--i]) + 1;
    return lines.slice(i);
}

/** A path with `*` for whole folder or file names: the newest existing file that matches (or the path itself). */
function expand(p) {
    if (p.indexOf('*') < 0) return p;
    let found = [''];
    p.split('/').forEach((seg, i) => {
        if (i === 0) return;
        if (seg.indexOf('*') < 0) { found = found.map((f) => f + '/' + seg); return; }
        const re = new RegExp('^' + seg.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$');
        found = [].concat.apply([], found.map((f) => { try { return fs.readdirSync(f || '/').filter((n) => re.test(n)).map((n) => f + '/' + n); } catch (e) { return []; } }));
    });
    const mt = (f) => { try { return fs.statSync(f).mtime.getTime(); } catch (e) { return -1; } };
    found = found.filter((f) => mt(f) >= 0).sort((a, b) => mt(b) - mt(a));
    return found.length ? found[0] : p;
}

function mask(text) { return text.replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, '<VIN>'); }

/** dns.lookup's shape over the lease's DNS servers (none: the unit's resolver). */
function lookupVia(servers) {
    const dns = require('dns');
    if (!servers || !servers.length || !dns.Resolver) return undefined;
    const r = new dns.Resolver();
    try { r.setServers(servers); } catch (e) { return undefined; }
    return (host, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        // (a newer Node asks for every address: opts.all; the car's Node 8 for one)
        r.resolve4(host, (e, a) => (e || !a || !a.length ? cb(e || new Error('no address for ' + host))
            : opts && opts.all ? cb(null, a.map((x) => ({ address: x, family: 4 }))) : cb(null, a[0], 4)));
    };
}

/** An HTTPS request: { method, host, path, headers, body (string), lookup } -> { status, text } (1 MB of it at most);
 *  rejects on a network error or after TIMEOUT_MS. */
function request(o) {
    return new Promise((resolve, reject) => {
        const data = o.body || '';
        const headers = Object.assign({ 'User-Agent': 'mgu-app-log-upload' }, o.headers || {});
        if (data) headers['Content-Length'] = Buffer.byteLength(data);
        const req = require('https').request({ host: o.host, method: o.method || 'GET', path: o.path, lookup: o.lookup, headers }, (res) => {
            const parts = [];
            let n = 0;
            res.on('data', (d) => { if (n < 1048576) { parts.push(d); n += d.length; } });
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
        });
        req.setTimeout(TIMEOUT_MS, () => req.abort());
        req.on('error', reject);
        req.end(data);
    });
}

/** PUT a file through GitHub's contents API: resolves the HTTP status, rejects on a network error. */
function put(cfg, file, body, lookup) {
    return request({
        method: 'PUT', host: 'api.github.com', lookup, body: JSON.stringify(body),
        path: '/repos/' + cfg.repo + '/contents/' + file.split('/').map(encodeURIComponent).join('/'),
        headers: { 'Authorization': 'Bearer ' + cfg.token, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
    });
}

class LogUpload {
    constructor(o) {
        this.file = o.file; this.dataDir = o.dataDir; this.app = o.app; this.version = o.version;
        this.log = o.log; this.enabled = o.enabled || (() => false);
        // other logs sent with this one (3.1.6): only well-formed entries
        this.also = (Array.isArray(o.also) ? o.also : []).filter((a) => a && typeof a.name === 'string' && /^[\w.-]+$/.test(a.name) &&
            (typeof a.file === 'string' || (typeof a.dir === 'string' && typeof a.match === 'string')));
        this.unreadable = {};                          // name -> the reason last logged
        this.put = o.put || put;                       // (tests)
        this.request = o.request || request;           // (tests)
        this.auth = o.auth || null;                    // ghauth.js GitHubAuth: the sign-in from a phone
        this.leases = o.leases || LEASES;
        this.stateFile = path.join(this.dataDir, 'upload-state.json');
        this.busy = false;
        this.last = null;                              // { at, what }
        const st = readJson(this.stateFile) || {};
        this.sent = typeof st.sent === 'string' ? st.sent : null;
        this.sentAt = st.sentAt || null;
        this.alsoSent = st.also && typeof st.also === 'object' ? st.also : {};   // name -> a line time, or the names sent
    }

    /** One of `also` it cannot read: logged once per reason. */
    cannot(a, e) {
        const why = e && e.code || String(e && e.message || e);
        if (this.unreadable[a.name] !== why) { this.unreadable[a.name] = why; this.log.warn('log upload: ' + a.name + ' not read: ' + why); }
    }

    /** What of `also` is new: [{ name, path, content (base64), what, mark() }] (path under the upload's dir). */
    alsoNew() {
        const out = [];
        this.also.forEach((a) => {
            try {
                if (a.file) {
                    const file = expand(a.file);
                    fs.accessSync(file, fs.constants.R_OK);
                    const lines = fit(newLines(file, this.alsoSent[a.name] || '', ANY_TS), MAX_BYTES);
                    if (!lines.length) return;
                    const first = ANY_TS.exec(lines[0]), last = ANY_TS.exec(lines.filter((l) => ANY_TS.test(l)).pop() || '');
                    const t0 = (first ? first[1] : new Date().toISOString()).replace(' ', 'T').replace(/\.\d+Z?$/, '').replace(/:/g, '-');
                    out.push({ name: a.name, path: a.name + '/' + t0.slice(0, 7) + '/' + t0 + '.log', what: lines.length + ' lines',
                        content: Buffer.from(mask(lines.join('\n')) + '\n').toString('base64'),
                        mark: () => { if (last) this.alsoSent[a.name] = last[1]; } });
                } else {
                    const re = new RegExp(a.match), sent = Array.isArray(this.alsoSent[a.name]) ? this.alsoSent[a.name] : [];
                    fs.readdirSync(a.dir).filter((n) => re.test(n) && sent.indexOf(n) < 0).sort().forEach((n) => {
                        const f = path.join(a.dir, n), size = fs.statSync(f).size;
                        if (size > MAX_FILE) { this.cannot({ name: a.name + '/' + n }, new Error('larger than ' + MAX_FILE + ' bytes')); return; }
                        out.push({ name: a.name, path: a.name + '/' + n, what: size + ' bytes', content: (/\.(log|txt)$/.test(n) ? Buffer.from(mask(fs.readFileSync(f, 'utf8'))) : fs.readFileSync(f)).toString('base64'),
                            mark: () => { const l = (Array.isArray(this.alsoSent[a.name]) ? this.alsoSent[a.name] : []).concat([n]); this.alsoSent[a.name] = l.slice(-KEEP_NAMES); } });
                    });
                }
                delete this.unreadable[a.name];
            } catch (e) { this.cannot(a, e); }
        });
        return out;
    }

    /** PUT, and once more under a name of its own when the name is taken (422/409): { r, name }. */
    async putOnce(cfg, file, body, lookup) {
        let r = await this.put(cfg, file, body, lookup), name = file;
        // 422: a file of that name is there already (an earlier try GitHub took, its answer lost on the way): sent
        // once more under a name of its own, as the lines after that try's are not in it
        if (r.status === 422 || r.status === 409) {
            const t = '-' + new Date().toISOString().slice(11, 19).replace(/:/g, '');
            const ext = /(\.tar\.gz|\.[^./]+)$/.exec(file);
            name = ext ? file.slice(0, ext.index) + t + ext[1] : file + t;
            r = await this.put(cfg, name, body, lookup);
        }
        return { r, name };
    }

    saveState() {
        try { fs.writeFileSync(this.stateFile, JSON.stringify({ sent: this.sent, sentAt: this.sentAt, also: this.alsoSent })); } catch (e) { /* read-only (preview) */ }
    }

    /** upload.json, read again at most every CONFIG_MS (status() is called for each frame of the settings; fresh: now). */
    config(fresh) {
        const now = Date.now();
        if (!fresh && this.cfgAt && now - this.cfgAt < CONFIG_MS) return this.cfg;
        const c = readJson(path.join(this.dataDir, 'upload.json'));
        this.cfgAt = now;
        this.cfg = !c || typeof c.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(c.repo) || typeof c.token !== 'string' || !c.token ? null
            : { repo: c.repo, token: c.token, branch: typeof c.branch === 'string' ? c.branch : null, dir: typeof c.dir === 'string' ? c.dir.replace(/^\/+|\/+$/g, '') : 'logs' };
        return this.cfg;
    }

    lease() {
        for (const f of [path.join(this.dataDir, 'uplink.json')].concat(this.leases)) {
            const l = readJson(f);
            if (l && Array.isArray(l.dns)) return l;
        }
        return null;
    }

    note(what) { this.last = { at: Date.now(), what }; return what; }

    /** A request over the uplink (names through its DNS): rejects at once without one. */
    http(req) {
        const lease = this.lease();
        if (!lease) return Promise.reject(Object.assign(new Error('no internet (mgu-uplink)'), { code: 'OFFLINE' }));
        return this.request(Object.assign({ lookup: lookupVia(lease.dns) }, req));
    }

    async send(why) {
        if (!this.enabled()) return 'off';
        if (this.busy) return 'busy';
        const fromFile = this.config(true), me = !fromFile && this.auth && this.auth.signedIn();
        if (!fromFile && !me) { if (!this.last || this.last.what !== 'no config') this.log.warn('log upload: not signed in with GitHub (Settings > Log upload), no upload.json in ' + this.dataDir); return this.note('no config'); }
        const lease = this.lease();
        if (!lease) { if (!this.last || this.last.what !== 'offline') this.log.info('log upload (' + why + '): no internet (no mgu-uplink lease), later'); return this.note('offline'); }
        // (the first upload: all the log holds, 512 KB at most)
        const lines = fit(newLines(this.file, this.sent || ''), MAX_BYTES);
        const others = this.alsoNew();
        if (!lines.length && !others.length) return this.note('nothing');
        this.busy = true;
        try {
            let cfg = fromFile;
            if (!cfg) {
                const token = await this.auth.token();
                if (!token) return this.note('no config');
                cfg = { repo: me.repo, token, branch: null, dir: 'logs' };
            }
            const lookup = lookupVia(lease.dns), under = (f) => (cfg.dir ? cfg.dir + '/' : '') + f;
            const refused = (what, r) => this.log.warn('log upload: ' + what + ': GitHub said ' + r.status + (r.status === 401 || r.status === 403 ? ' (the token: its repository and "Contents: read and write")' : r.status === 404 ? ' (no such repository for this token)' : '') + ' ' + String(r.text || '').slice(0, 120));
            let failed = false;
            if (lines.length) {
                const first = TS.exec(lines[0]), lastT = TS.exec(lines.filter((l) => TS.test(l)).pop() || '');
                const t0 = (first ? first[1] : new Date().toISOString()).replace(/\.\d+Z$/, '').replace(/:/g, '-');
                const file = under(this.app + '/' + t0.slice(0, 7) + '/' + t0 + '-' + this.version + '.log');
                const body = { message: this.app + ' ' + this.version + ' log (' + why + ', ' + lines.length + ' lines)', content: Buffer.from(mask(lines.join('\n')) + '\n').toString('base64') };
                if (cfg.branch) body.branch = cfg.branch;
                const { r, name } = await this.putOnce(cfg, file, body, lookup);
                if (r.status !== 201 && r.status !== 200) { refused(this.app, r); failed = true; }
                else {
                    this.sent = lastT ? lastT[1] : new Date().toISOString();
                    this.sentAt = Date.now();
                    this.saveState();
                    this.log.info('log upload (' + why + '): ' + lines.length + ' lines sent to ' + cfg.repo + ' ' + name);
                }
            }
            for (const o of others) {
                const body = { message: o.name + ' log via ' + this.app + ' (' + why + ', ' + o.what + ')', content: o.content };
                if (cfg.branch) body.branch = cfg.branch;
                const { r, name } = await this.putOnce(cfg, under(o.path), body, lookup);
                if (r.status !== 201 && r.status !== 200) { refused(o.name, r); failed = true; continue; }
                o.mark();
                this.sentAt = Date.now();
                this.saveState();
                this.log.info('log upload (' + why + '): ' + o.name + ', ' + o.what + ', sent to ' + cfg.repo + ' ' + name);
            }
            return this.note(failed ? 'failed' : 'sent');
        } catch (e) {
            this.log.warn('log upload (' + why + '): ' + (e && e.code || e && e.message || e) + ', later');
            return this.note('failed');
        } finally { this.busy = false; }
    }

    status() {
        if (!this.enabled()) return 'Off';
        const me = !this.config() && this.auth && this.auth.signedIn();
        if (!this.config() && !me) return this.auth ? 'Not signed in: press to sign in with GitHub on your phone' : 'Needs upload.json in the app\'s data folder';
        // in the car's local time where the app keeps it (localtime.js: the head unit's own clock is UTC), date and time
        // alike; its file read at most every 30 s (the Settings row asks for this each frame)
        if (!this._lt || Date.now() - this._ltAt > 30000) { this._lt = new LocalTime({ dataDir: this.dataDir }); this._ltAt = Date.now(); }
        const lt = this._lt;
        const t = (ms) => { const d = lt.at(ms); return d.toISOString().slice(0, 10) + ' ' + d.toISOString().slice(11, 16); };
        const last = this.sentAt ? 'last sent ' + t(this.sentAt) : 'nothing sent yet';
        if (this.last && this.last.what === 'offline') return 'No internet (mgu-uplink): ' + last;
        if (this.last && this.last.what === 'failed') return 'Last try failed (see the log): ' + last;
        return (me ? 'On, to ' + me.repo + ': ' : 'On: ') + last + (me ? '' : '. Press to send now');
    }
}

module.exports = { LogUpload, newLines, fit, mask, lookupVia, request, ANY_TS, expand };
