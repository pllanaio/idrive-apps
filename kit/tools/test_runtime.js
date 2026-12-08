'use strict';

// Kit runtime (display.js, renderd.js, mgu.js Settings) against a stand-in mgu-render on a Unix socket: the
// unchanged-frame skip and its keepalive, a sheet that throws, X_STATE front flips, a reconnect after a cut
// message, the theme kept on a fresh install; signals.js's queue of native calls against a stand-in someip module.
// No SDK, renderer or car needed:
//   node kit/tools/test_runtime.js

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgu-rt-'));
process.env.MGU_RENDERD_SOCKET = path.join(dir, 'render.sock');
['MGU_RENDERER', 'MGU_RENDERD_FILE', 'MGU_RENDERD_PROTO', 'MGU_NO_GRAB'].forEach((k) => delete process.env[k]);
process.env.MGU_BAR_IDLE_MS = '1200';         // (display.js: the bar hidden while idle, sooner here)
process.env.MGU_EMBED_GRACE_MS = '400';     // (the in-page grace after a dropped connection, short for the test)
const { Display } = require('../runtime/display');
const { RenderClient } = require('../runtime/renderd');
const themes = require('../runtime/themes');

const FRAME = 7, READY = 101, TICK = 102, TOUCH = 105, X_READY = 0x4d520101, X_STATE = 0x4d520102, X_CCU = 0x4d520103;
const uncaught = [];
process.on('uncaughtException', (e) => uncaught.push(e));     // (else node exits, as mgu.js does on the car)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u32 = (...a) => Buffer.from(new Uint32Array(a).buffer);
function msg(type, p) {
    const b = Buffer.alloc(8 + p.length + ((4 - (p.length & 3)) & 3));
    b.writeUInt32LE(type, 0); b.writeUInt32LE(b.length - 8, 4); p.copy(b, 8);
    return b;
}
async function waitFor(fn, ms) {
    for (const t0 = Date.now(); Date.now() - t0 < (ms || 2000); await sleep(10)) if (fn()) return true;
    return false;
}

// the renderer's side: the app's FRAMEs (time of each, a TICK back for each), READY on connect (onConn)
let onConn = null;
const server = net.createServer((s) => {
    const c = { s, frames: [], msgs: [], buf: Buffer.alloc(0), send: (t, p) => s.write(msg(t, p)) };
    s.on('data', (d) => {
        c.buf = Buffer.concat([c.buf, d]);
        while (c.buf.length >= 8) {
            const t = c.buf.readUInt32LE(0), n = c.buf.readUInt32LE(4);
            if (c.buf.length < 8 + n) break;
            c.msgs.push({ t, p: c.buf.slice(8, 8 + n) });
            c.buf = c.buf.slice(8 + n);
            if (t === FRAME) { c.frames.push(Date.now()); c.send(TICK, u32(c.frames.length, 0)); }
        }
    });
    s.on('error', () => {});
    onConn(c);
});
const ready = (c) => { c.send(X_READY, u32(1, 1, 7)); c.send(READY, u32(4, 1920, 720, 1)); };   // touch, controller, front gate
const ccu = (k, pb, df) => { const b = Buffer.alloc(5); b.writeUInt16BE(k, 1); b[3] = pb; b[4] = df; return b; };
const touch = (phase, x, y) => { const b = Buffer.alloc(12); b.writeUInt32LE(phase, 0); b.writeFloatLE(x, 4); b.writeFloatLE(y, 8); return b; };

/** A Display on the stand-in renderer, the kit running the screen (full-screen layout, touch), shown. */
async function setup(o) {
    let conn = null;
    // o.embedBox: the renderer offers in-page drawing (mgu-render's page template) with that box; o.fullBox: its
    // whole-screen template too (caps bit 9, the box in words 13-16)
    onConn = (c) => {
        conn = c;
        if (!(o && o.embedBox)) { ready(c); return; }
        const words = o.embedBox.concat([108, 82, 1790, 638], o.fullBox ? [0, 0].concat(o.fullBox) : []);
        c.send(X_READY, Buffer.concat([u32(1, 3, o.fullBox ? 7 | 512 : 7), Buffer.from(new Int32Array(words).buffer)]));
        c.send(READY, u32(4, 1920, 720, 1));
    };
    const log = { errors: [], info() {}, warn() {}, debug() {}, error: (...a) => log.errors.push(a) };
    const vis = new Set(['MAIN']), visH = [];
    const ui = {
        rhmi: null, close() {}, visible() {}, onVisible: (fn) => visH.push(fn), isVisible: (n) => vis.has(n),
        setVisible: (v) => { if (v) vis.add('MAIN'); else vis.delete('MAIN'); visH.forEach((fn) => fn('MAIN', v)); },
    };
    const spec = { id: 'test', title: 'Test', screens: [{ name: 'MAIN', kind: 'canvas', embed: (o && o.embed) || false, buttons: [['BTN_SETTINGS', 'Settings']] }] };
    if (o && o.embed) {
        ui.embed = { screen: 'MAIN', state: 'MAIN_EMBED', page: 'MAIN_EMBED', full: o.embed === 'full' ? 'MAIN_FULL' : null, on: false };
        ui.embedCalls = []; ui.embedStates = [];
        ui.useEmbed = (on, full) => {
            if (ui.embed.on !== on) ui.embedCalls.push(on);
            ui.embed.on = on;
            if (on) { ui.embed.state = full && ui.embed.full ? ui.embed.full : ui.embed.page; ui.embedStates.push(ui.embed.state); }
        };
    }
    const set = (o && o.settings) || {}, shownBar = [];
    ui.visible = (name, on) => shownBar.push(name + ':' + (on ? 1 : 0));
    const d = new Display(ui, log, spec, { get: (k) => set[k], onChange() {} }, () => themes.theme());
    assert(await waitFor(() => conn && d.active() && (o && o.standard ? d.gpu && d.gpu.ready : d.own())), 'display on the renderer');
    return { d, ui, log, c: conn, shownBar, end() { d.closeSheet(); d.gpu.close(); clearInterval(d.keepTimer); } };
}
/** The app draws its page (v: what changes) and hands it over, as ui.image does. */
function page(d, v) {
    const r = d.canvas(1600, 520);
    r.fillRect(100, 100, 400, 200, '#ff0000'); r.fillRect(0, 300, v, 10, '#00ff00');
    d.present('MAIN', r, () => Promise.resolve());
}

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test('the bottom bar in the standard layout: hidden while idle, a touch on the page shows it (setting barHide)', async () => {
    const t = await setup({ standard: true, settings: { layout: 'standard', barHide: 'auto' } });
    try {
        assert(!t.d.own(), 'standard layout: the HMI has its bar');
        assert(await waitFor(() => t.shownBar.indexOf('BTN_SETTINGS:0') >= 0, 3000), 'hidden after the idle time: ' + t.shownBar.join(' '));
        t.shownBar.length = 0;
        t.c.send(TOUCH, touch(1, 800, 300)); t.c.send(TOUCH, touch(3, 800, 300));
        assert(await waitFor(() => t.shownBar.indexOf('BTN_SETTINGS:1') >= 0, 1000), 'a touch shows it again: ' + t.shownBar.join(' '));
    } finally { t.end(); }
});

test('ctx.onTilt: the app takes a push (a key: the knob onto that button once drawn), else the kit\'s own', async () => {
    const t = await setup();
    try {
        const seen = [];
        t.d.onTilt = (dir) => { seen.push(dir); return dir === 'W' ? 'rail-1' : null; };
        const r = t.d.canvas(1600, 520); r.target(20, 100, 200, 50, () => null, 'rail-1'); r.target(400, 100, 200, 50, () => null, 'other');
        t.c.send(X_CCU, ccu(0, 0, 0)); t.c.send(X_CCU, ccu(0, 0, 10)); await sleep(50);      // pushed left
        t.d.present('MAIN', r, () => Promise.resolve()); await sleep(30);
        assert.deepStrictEqual(seen, ['W']);
        assert.strictEqual(t.d.focusKey, 'tgt:rail-1', 'the knob on the named button: ' + t.d.focusKey);
        t.c.send(X_CCU, ccu(0, 0, 0)); t.c.send(X_CCU, ccu(0, 0, 4)); await sleep(50);       // pushed right: not taken
        assert.deepStrictEqual(seen, ['W', 'E']);
        assert(t.d.focusKey !== 'tgt:rail-1', 'not taken: the kit moved the knob itself: ' + t.d.focusKey);
    } finally { t.end(); }
});

test('map style (layout "map"): the full layout, the app\'s tabs in the HMI\'s top strip (no name, no Settings tab), Settings from the app', async () => {
    const t = await setup({ settings: { layout: 'map' } });
    try {
        assert(t.d.own() && t.d.mapStyle(), 'map style where the kit runs the screen');
        const r = t.d.canvas(1600, 520); r.chrome = { tabs: { tabs: ['Driving', 'M View'], sel: 1, badges: [] } };
        t.d.present('MAIN', r, () => Promise.resolve()); await sleep(30);
        // 2.9.2: the app's pages in the top strip, between the home button and the status box (no Settings tab: the app's bar)
        assert.deepStrictEqual(t.d._tabList().tabs, ['Driving', 'M View'], 'the app\'s tabs, no Settings tab');
        // 2.5.2: the page over the back arrow column too, the same margin left and right; its touches the app's
        const pl = t.d.place, lx = pl.ox + 24 * pl.scale, rx = pl.w - (pl.ox + 1576 * pl.scale);
        assert(Math.abs(lx - rx) <= 2 && lx < 40, 'the cards as far from the left edge as from the right: ' + lx + ' / ' + rx);
        const cl = JSON.parse(t.d.gpu.claimed || '[]');
        assert(cl.some((q) => q.x * pl.scale + pl.ox <= 1 && q.y * pl.scale + pl.oy >= 70), 'the page claimed from the left edge: ' + t.d.gpu.claimed);
        const texts = [], rec = t.d.chromeRec, tx = rec.text, fills = [], fr = rec.fillRect;
        rec.text = function (str, ...rest) { texts.push(String(str)); return tx.call(this, str, ...rest); };
        rec.fillRect = function (x, y, w, h, c) { fills.push([x, y, w, h, c]); return fr.apply(this, arguments); };
        t.d._drawChrome(t.d.canvas(1600, 520));
        rec.text = tx; rec.fillRect = fr;
        // the tabs drawn in the strip, the page's own (no app name, no black header), the selected one marked
        assert(texts.indexOf('DRIVING') >= 0 && texts.indexOf('M VIEW') >= 0 && texts.indexOf('Settings') < 0 && texts.indexOf('SETTINGS') < 0, 'the tabs in the strip: ' + texts.join(' | '));
        assert(!fills.some((f) => f[1] === 0 && f[3] >= 60 && /^#000000$/i.test(String(f[4]))), 'no black header: the strip is the page\'s background');
        const tabs = rec.tabRects || [];
        assert(tabs.length === 2 && tabs.every((q) => q.y === 0 && q.x + q.w <= 1340), 'tab places left of the status box: ' + JSON.stringify(tabs));
        // touches: the tabs' places only, the rest of the top bar (the status box) the HMI's
        t.d._claimTabs(tabs, null);
        const cl2 = JSON.parse(t.d.gpu.claimed || '[]');
        assert(!cl2.some((q) => q.y * pl.scale + pl.oy < 40 && (q.x + q.w) * pl.scale + pl.ox > 1350), 'the status box left to the HMI: ' + t.d.gpu.claimed);
        // 2.6.9: the controller on a place marked 'hint' (an edge that opens a side bar): a slim chevron at the edge, no ring
        const calls = [], spy = (name) => { const f = rec[name]; rec[name] = function () { calls.push(name); return f.apply(this, arguments); }; return () => { rec[name] = f; }; };
        t.d.pageTargets = [{ x: 12, y: 190, w: 44, h: 160, key: 'rail', r: 'hint', run() {} }, { x: 600, y: 200, w: 200, h: 50, key: 'btn', run() {} }];
        t.d.focusKey = 'tgt:rail';
        let undo = [spy('polyline'), spy('strokeRoundRect')];
        const lines = [], pl0 = rec.polyline;
        rec.polyline = function (pts) { lines.push(pts); return pl0.apply(this, arguments); };
        t.d._drawChrome(t.d.canvas(1600, 520));
        rec.polyline = pl0; undo.forEach((u) => u());
        assert(lines.length === 1 && lines[0].length === 3 && lines[0][1][0] > lines[0][0][0] && lines[0][0][0] < 40, 'a chevron pointing in, at the left edge: ' + JSON.stringify(lines));
        assert(calls.indexOf('strokeRoundRect') < 0, 'no ring round it: ' + calls);
        // an ordinary button keeps its ring
        t.d.focusKey = 'tgt:btn';
        undo = [spy('strokeRoundRect')];
        t.d._drawChrome(t.d.canvas(1600, 520));
        undo.forEach((u) => u());
        assert(calls.indexOf('strokeRoundRect') >= 0, 'a ring round a button');
        let opened = 0;
        t.d._click = (id) => { if (id === 'BTN_SETTINGS') opened++; };
        t.d.openSettings();
        assert.strictEqual(opened, 1, 'Settings opened as its button does');
    } finally { t.end(); }
});

test('3.1.4 the frame copies reuse their buffers: each change still sent, the unchanged ones counted, the kept frame the newest', async () => {
    const t = await setup(), c = t.c;
    try {
        // (the full layout: the app's own words go through the reused store too, then the header over them)
        const sent = () => c.frames.length;
        let n = sent();
        page(t.d, 10); await sleep(30); page(t.d, 30); await sleep(30); page(t.d, 10); await sleep(30);
        assert.strictEqual(sent(), n + 3, 'A, B, A: three changes, three FRAMEs (the last frame kept as a copy, not a view of the next)');
        page(t.d, 10); page(t.d, 10); page(t.d, 10);
        assert.strictEqual(t.d.stillFrames, 3, 'three unchanged frames in a row');
        page(t.d, 40);
        assert.strictEqual(t.d.stillFrames, 0, 'a changed one: 0 again');
        await sleep(30);
        // a bigger frame (the store grows), then the kept frame (the renderer's keepalive, the software fallback) is it
        const r = t.d.canvas(1600, 520);
        for (let i = 0; i < 200; i++) r.fillRect(i, i, 5, 5, '#0000ff');
        const want = Array.from(r.words());
        n = sent();
        t.d.present('MAIN', r, () => Promise.resolve()); await sleep(30);
        assert.strictEqual(sent(), n + 1, 'the bigger frame sent');
        page(t.d, 50);
        const kept = Array.from(t.d.last.frame.words());
        assert(kept.length !== want.length || kept.some((x, i) => x !== want[i]), 'the kept frame follows the newest, not the bigger one before it');
        assert.strictEqual(t.d.lastWords.length, t.d.last.frame.words().length * 4, 'the last frame\'s copy is as long as the newest frame');
    } finally { t.end(); }
});

test('unchanged frames: not sent again, but one a second (the renderer hides an app quiet for 3 s)', async () => {
    const t = await setup(), c = t.c;
    try {
        const t0 = Date.now();
        while (Date.now() - t0 < 2500) { page(t.d, 10); await sleep(16); }
        const f = c.frames.slice(), gaps = f.slice(1).map((x, i) => x - f[i]).concat(Date.now() - f[f.length - 1]);
        console.log('  a static page at 60 fps for 2.5 s: ' + f.length + ' FRAMEs, longest gap ' + Math.max(...gaps) + ' ms');
        assert(f.length >= 2 && f.length <= 6, 'FRAMEs for a static page: ' + f.length);
        assert(Math.max(...gaps) < 1600, 'the longest time without a FRAME: ' + Math.max(...gaps) + ' ms');
        // a changed page: at once
        let n = c.frames.length;
        page(t.d, 20); await sleep(50);
        assert.strictEqual(c.frames.length, n + 1, 'a changed page');
        // the header changed (the knob turned onto a tab), the page did not: at once, and only once
        n = c.frames.length;
        c.send(X_CCU, ccu(0, 0, 0)); c.send(X_CCU, ccu(1, 0, 0)); await sleep(50);
        assert.strictEqual(t.d.focusTab, 0);
        assert.strictEqual(c.frames.length, n + 1, 'the header changed');
        page(t.d, 20); await sleep(50);
        assert.strictEqual(c.frames.length, n + 1, 'the same page with the same header');
        // shown again: the picture comes back once the HMI's page has opened (display.js SHOW_DELAY_MS, 350 ms),
        // then the same page goes out at once
        t.ui.setVisible(false); t.ui.setVisible(true);
        await sleep(450);
        n = c.frames.length;
        page(t.d, 20); await sleep(50);
        assert.strictEqual(c.frames.length, n + 1, 'shown again');
        // a sheet painted every 33 ms that does not change: its first frame, then the keepalive
        n = c.frames.length;
        assert(t.d.openSheet({ draw: (r) => { r.fillRect(0, 0, 50, 50, '#0000ff'); return []; }, move() {} }));
        await sleep(1500);
        console.log('  a static sheet for 1.5 s: ' + (c.frames.length - n) + ' FRAMEs');
        assert(c.frames.length - n >= 2 && c.frames.length - n <= 4, 'FRAMEs for a static sheet: ' + (c.frames.length - n));
        // closed: the page again, at once
        n = c.frames.length;
        t.d.closeSheet(); await sleep(50);
        assert.strictEqual(c.frames.length, n + 1, 'the sheet closed');
    } finally { t.end(); }
});

test('a sheet\'s press, back and touch target that throw: logged, the app runs on', async () => {
    const t = await setup(), c = t.c;
    try {
        page(t.d, 10);
        const boom = (w) => () => { throw new Error(w); };
        assert(t.d.openSheet({ draw: () => [{ x: 0, y: 0, w: 1600, h: 520, act: boom('act') }], move() {}, press: boom('press'), back: boom('back') }));
        const n = uncaught.length;
        c.send(X_CCU, ccu(0, 0, 0)); c.send(X_CCU, ccu(0, 1, 0));                      // press
        c.send(X_CCU, ccu(0, 0, 0)); c.send(X_CCU, ccu(0, 0, 10));                     // push left
        c.send(TOUCH, touch(1, 800, 300)); c.send(TOUCH, touch(3, 800, 300));          // a tap on the target
        await sleep(100);
        // (an uncaught exception ends the app on the car: mgu.js process.exit(1), and the platform wipes its data)
        assert.deepStrictEqual(uncaught.slice(n).map((e) => e.message), [], 'uncaught in the socket\'s data handler');
        assert.deepStrictEqual(t.log.errors.map((a) => a[0] + ' ' + a[1].message), ['sheet press', 'sheet back', 'sheet act']);
        assert(t.d.sheet, 'the sheet stays open');
    } finally { t.end(); }
});

test('not in front, then in front (not on screen yet) within 1.5 s: the app stays on the renderer', async () => {
    const t = await setup(), c = t.c;
    try {
        page(t.d, 10);
        c.send(X_STATE, u32(1, 0, 0)); await sleep(100);
        c.send(X_STATE, u32(1, 0, 1)); await sleep(1700);
        assert(!t.d.blocked, 'blocked though in front');
        assert(t.d.own());
        // not in front for good: blocked after 1.5 s
        c.send(X_STATE, u32(1, 0, 0)); await sleep(1700);
        assert.strictEqual(t.d.blocked, true, 'not in front for 1.5 s');
    } finally { t.end(); }
});

test('ctx.onTouch: a gesture the app takes gets every move and no tap; one it does not take taps as before', async () => {
    const t = await setup(), d = t.d;
    try {
        const seen = [], taps = [];
        d.onTouch = (phase, x, y) => { seen.push([phase, x, y]); return phase === 1 ? x < 500 : true; };
        d.onTap = (x, y) => { taps.push([x, y]); };
        d._touch(1, 300, 300); d._touch(2, 320, 310); d._touch(2, 360, 330); d._touch(3, 360, 330);
        await sleep(20);
        assert.deepStrictEqual(seen, [[1, 300, 300], [2, 320, 310], [2, 360, 330], [3, 360, 330]], 'taken: every move to the app');
        assert.strictEqual(taps.length, 0, 'taken: no tap');
        seen.length = 0;
        d._touch(1, 900, 300); d._touch(3, 900, 300);
        await sleep(20);
        assert.deepStrictEqual(seen, [[1, 900, 300]], 'not taken: only asked on the down');
        assert.deepStrictEqual(taps, [[900, 300]], 'not taken: a tap as before');
    } finally { t.end(); }
});

test('a connection cut in the middle of a message: the next connection\'s READY is read', async () => {
    let n = 0;
    onConn = (c) => {
        if (n++) { ready(c); return; }
        c.s.write(Buffer.concat([u32(TICK, 8), u32(1)]));                              // 4 of TICK's 8 bytes
        setTimeout(() => c.s.destroy(), 50);
    };
    const g = new RenderClient('test', { info() {}, warn() {}, error() {} }, { native: true });
    try {
        let readyN = 0;
        g.on('ready', () => readyN++);
        g.connect();
        await waitFor(() => readyN, 5000);
        assert.strictEqual(n, 2, 'connected again');
        assert.strictEqual(readyN, 1, 'READY after the reconnect');
        assert(g.native && g.info && g.info.touch, 'X_READY after the reconnect');
    } finally { g.close(); }
});

test('X_READY: whether the renderer offers in-page drawing (embed) now, and its box, is read and logged', async () => {
    const lines = [];
    onConn = (c) => { c.send(X_READY, Buffer.concat([u32(1, 3, 7), Buffer.from(new Int32Array([104, 88, 1796, 632, 0, 0, 1920, 720]).buffer)])); c.send(READY, u32(4, 1920, 720, 1)); };
    const g = new RenderClient('test', { info: (m) => lines.push(m), warn() {}, error() {} }, { native: true });
    try {
        let ok = 0;
        g.on('ready', () => ok++);
        g.connect();
        await waitFor(() => ok, 5000);
        assert(g.info.embed === true && g.info.embedBox.join() === '104,88,1796,632', JSON.stringify(g.info));
        assert(lines.some((m) => /connected.*"embed":true,"embedBox":\[104,88,1796,632\]/.test(m)), lines.join(' | '));
    } finally { g.close(); }
    onConn = (c) => ready(c);
    const h = new RenderClient('test', { info() {}, warn() {}, error() {} }, { native: true });
    try {
        let ok = 0;
        h.on('ready', () => ok++);
        h.connect();
        await waitFor(() => ok, 5000);
        assert(h.info.embed === false && !h.info.embedBox, 'layer only (no page template): ' + JSON.stringify(h.info));
    } finally { h.close(); }
});

test('in-page (embed): a screen with "embed": true asks for it where offered, laid out under BMW\'s strip, not hidden by a popup', async () => {
    const X_MODE = 0x4d520001, PLACE = 2;
    const t = await setup({ embed: true, embedBox: [0, 0, 1920, 720] }), d = t.d;
    try {
        assert.strictEqual(d.embedOn, true, 'in-page');
        assert.deepStrictEqual(t.ui.embedCalls, [true], 'the in-page state opened instead of the screen');
        await sleep(100);
        const modes = t.c.msgs.filter((m) => m.t === X_MODE).map((m) => m.p.readUInt32LE(0));
        assert.strictEqual(modes[modes.length - 1], 2, 'X_MODE embed last: ' + modes.join());
        const pl = t.c.msgs.filter((m) => m.t === PLACE).pop().p;
        const sent = { x: pl.readInt32LE(0), y: pl.readInt32LE(4), w: pl.readInt32LE(8), h: pl.readInt32LE(12), oy: pl.readFloatLE(24) };
        assert.deepStrictEqual([sent.x, sent.y, sent.w, sent.h], [0, 0, 1920, 720], 'the renderer gets the whole box');
        assert(d.place.y === 88 && d.place.h === 632 && d.place.embedTop === 88, 'the layout under the strip: ' + JSON.stringify(d.place));
        assert(Math.abs(sent.oy - (d.place.oy + 88)) < 0.01, 'the page 88 px lower on the surface: ' + sent.oy + ' vs ' + d.place.oy);
        assert(d.own(), 'the kit runs the screen');
        // an HMI popup takes the focus: BMW draws it over the app, which stays shown
        t.ui.hasFocus = () => false;
        assert(d.active() && d._shown(), 'shown under a popup');
        page(d, 50); await sleep(50);
        assert.strictEqual(t.log.errors.length, 0, JSON.stringify(t.log.errors));
    } finally { t.end(); }
    // the same renderer, a screen without "embed": layer as before
    const u = await setup({ embedBox: [0, 0, 1920, 720] });
    try {
        assert(!u.d.embedOn && u.d.place.y === 0 && !u.d.place.embedTop, 'layer: ' + JSON.stringify(u.d.place));
    } finally { u.end(); }
    // the stock template's box (under the strip): in-page, nothing to move
    const v = await setup({ embed: true, embedBox: [104, 88, 1796, 632] });
    try {
        assert(v.d.embedOn && v.d.place.y === 88 && v.d.place.h === 632 && !v.d.place.embedTop, 'stock box: ' + JSON.stringify(v.d.place));
    } finally { v.end(); }
});

test('in-page full screen: a screen with "embed": "full" asks for the whole-screen template where offered, else the page box', async () => {
    const X_MODE = 0x4d520001, PLACE = 2;
    const lastMode = (t) => t.c.msgs.filter((m) => m.t === X_MODE).map((m) => Array.from(new Uint32Array(m.p.buffer.slice(m.p.byteOffset, m.p.byteOffset + m.p.length)))).pop();
    const t = await setup({ embed: 'full', embedBox: [104, 88, 1796, 632], fullBox: [0, 0, 1920, 720] }), d = t.d;
    try {
        assert(d.gpu.info.full && d.gpu.info.fullBox.join() === '0,0,1920,720', JSON.stringify(d.gpu.info));
        assert.strictEqual(d.embedOn, true, 'in-page');
        assert.deepStrictEqual(t.ui.embedCalls, [true], 'the in-page state opened instead of the screen');
        assert.strictEqual(t.ui.embed.state, 'MAIN_FULL', 'the whole screen\'s state');
        await sleep(100);
        assert.deepStrictEqual(lastMode(t), [2, 1], 'X_MODE embed on the whole-screen template');
        const pl = t.c.msgs.filter((m) => m.t === PLACE).pop().p;
        assert.deepStrictEqual([pl.readInt32LE(0), pl.readInt32LE(4), pl.readInt32LE(8), pl.readInt32LE(12)], [0, 0, 1920, 720], 'the whole screen');
        assert(d.place.y === 88 && d.place.h === 632 && d.place.embedTop === 88, 'the layout under BMW\'s strip: ' + JSON.stringify(d.place));
        assert.strictEqual(t.log.errors.length, 0, JSON.stringify(t.log.errors));
    } finally { t.end(); }
    // only the page box's template loaded (a renderer without the whole-screen one): the page box's state, as with true
    const u = await setup({ embed: 'full', embedBox: [104, 88, 1796, 632] });
    try {
        assert(u.d.embedOn && !u.d.embedFull && !u.d.gpu.info.full, 'page box: ' + JSON.stringify(u.d.gpu.info));
        assert.strictEqual(u.ui.embed.state, 'MAIN_EMBED', 'the page box\'s state');
        assert(u.d.place.y === 88 && u.d.place.h === 632 && !u.d.place.embedTop, 'under BMW\'s title bar: ' + JSON.stringify(u.d.place));
        await sleep(100);
        assert.deepStrictEqual(lastMode(u), [2], 'X_MODE embed, the page box');
    } finally { u.end(); }
    // "embed": true beside a renderer offering both: the page box, as before
    const v = await setup({ embed: true, embedBox: [104, 88, 1796, 632], fullBox: [0, 0, 1920, 720] });
    try {
        assert(v.d.embedOn && v.d.place.y === 88 && !v.d.place.embedTop, 'page box: ' + JSON.stringify(v.d.place));
        await sleep(100);
        assert.deepStrictEqual(lastMode(v), [2], 'X_MODE embed, the page box');
    } finally { v.end(); }
});

test('in-page map style: no tab row, the page right under BMW\'s strip, BMW\'s title names the page or the sheet', async () => {
    const t = await setup({ embed: true, embedBox: [0, 0, 1920, 720], settings: { layout: 'map' } }), d = t.d;
    const titles = [];
    t.ui.text = (name, text) => { titles.push(name + '=' + text); return Promise.resolve(); };
    try {
        assert(d.embedOn && d.mapStyle(), 'in-page map style');
        assert.strictEqual(d.headH(), 0, 'no tab row');
        assert(d.place.left === 84 && d.place.ox >= 84 - 12 * d.place.scale, 'BMW\'s back arrow column a margin of its own: ' + JSON.stringify(d.place));
        assert.deepStrictEqual(d._tabList().tabs, [], 'no tabs for the controller either: the side bar has the pages');
        assert(d.place.y === 88 && d.place.oy - 0 <= 88, 'the page from under the strip: ' + JSON.stringify(d.place));
        const r = d.canvas(1600, 520);
        r.chrome = { tabs: { tabs: ['Driving', 'Performance'], sel: 1, badges: [] } };
        d.present('MAIN', r, () => Promise.resolve());
        assert.deepStrictEqual(titles, ['MAIN_EMBED_TITLE=Performance'], 'the page in BMW\'s title: ' + titles.join());
        // nothing of the kit's over the page's top: no header band (2.9.9 drew the black one there, over the side bar)
        const { Recorder } = require('../runtime/record'), fill = Recorder.prototype.fillRect, bands = [];
        Recorder.prototype.fillRect = function (x, y, w, h, col) { if (y === 0 && h >= 60 && w > 600) bands.push([x, y, w, h, col]); return fill.apply(this, arguments); };
        try { d._drawChrome(d.canvas(1600, 520)); } finally { Recorder.prototype.fillRect = fill; }
        assert.deepStrictEqual(bands, [], 'a band over the page\'s top: ' + JSON.stringify(bands));
        d.present('MAIN', r, () => Promise.resolve());
        assert.strictEqual(titles.length, 1, 'written once while it stays');
        d.openSheet({ title: 'Settings', draw: () => [], move() {}, press() {}, back: () => 'close' });
        assert.strictEqual(titles[titles.length - 1], 'MAIN_EMBED_TITLE=Settings', 'a sheet\'s title while it is open');
        d.closeSheet();
        assert.strictEqual(titles[titles.length - 1], 'MAIN_EMBED_TITLE=Performance', 'the page again');
        assert.strictEqual(t.log.errors.length, 0, JSON.stringify(t.log.errors));
    } finally { t.end(); }
});

test('in-page: a dropped connection comes back at once and the in-page state stays; a renderer that stays away: the screen\'s own state', async () => {
    const t = await setup({ embed: true, embedBox: [0, 0, 1920, 720] }), d = t.d;
    try {
        assert.deepStrictEqual(t.ui.embedCalls, [true]);
        const t0 = Date.now();
        t.c.s.destroy();                                      // the renderer sends the app back elsewhere
        assert(await waitFor(() => d.gpu.ready && d.embedOn, 2000), 'connected again');
        assert(Date.now() - t0 < 1500, 'at once, not after 3 s: ' + (Date.now() - t0) + ' ms');
        await sleep(600);
        assert.deepStrictEqual(t.ui.embedCalls, [true], 'the in-page state kept: no page switch (a black page) for a drop');
        // now it stays away: every connection closed at once, before READY
        onConn = (c) => c.s.destroy();
        d.gpu.sock.destroy();
        assert(await waitFor(() => t.ui.embedCalls.length === 2, 3000), 'after the grace: ' + JSON.stringify(t.ui.embedCalls));
        assert.strictEqual(t.ui.embedCalls[1], false, 'the screen\'s own state again');
        assert(!d.embedOn);
    } finally { t.end(); }
});

test('the one-time move to the new default theme: a theme picked on a fresh install stays', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'mgu.js'), 'utf8').replace(/\r\n/g, '\n');
    const cls = src.match(/class Settings[\s\S]*?\n}\n/)[0];      // (as hu-stub.js: the real class without the SDK)
    const make = (sub) => {
        const dd = path.join(dir, sub);
        fs.mkdirSync(dd);
        return new Function('fs', 'path', 'DATA_DIR', 'log', cls + '\nreturn Settings;')(fs, path, dd, { warn() {}, error() {} });
    };
    const file = (sub) => path.join(dir, sub, 'settings.json');
    const schema = [{ key: 'theme', type: 'choice', default: 'm_tricolour', options: [] }, { key: 'units', type: 'choice', default: 'metric', options: [] }];
    // fresh install: no file until something is set; a theme set then stays
    let S = make('fresh');
    assert.strictEqual(new S(schema).get('theme'), 'm_tricolour');
    assert(!fs.existsSync(file('fresh')), 'a fresh start writes no file');
    new S(schema).set('theme', 'amber');
    assert.strictEqual(new S(schema).get('theme'), 'amber', 'theme picked on a fresh install, next start');
    // another setting set first, the theme later: stays too
    S = make('fresh2');
    new S(schema).set('units', 'imperial');
    new S(schema).set('theme', 'amber');
    assert.strictEqual(new S(schema).get('theme'), 'amber', 'theme picked after another setting, next start');
    // saved before the new default (no mark): moved to it once, the next choice stays
    S = make('old');
    fs.writeFileSync(file('old'), JSON.stringify({ theme: 'amber', units: 'imperial' }));
    const o = new S(schema);
    assert.strictEqual(o.get('theme'), 'm_tricolour', 'an old save moves to the new default');
    assert.strictEqual(o.get('units'), 'imperial');
    assert.strictEqual(JSON.parse(fs.readFileSync(file('old'), 'utf8'))._themeV, 2);
    o.set('theme', 'amber');
    assert.strictEqual(new S(schema).get('theme'), 'amber');
});

test('settings: aliases, "when" and "group" (the drawn settings sheet), "hidden"', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'mgu.js'), 'utf8').replace(/\r\n/g, '\n');
    const cls = src.match(/class Settings[\s\S]*?\n}\n/)[0];
    const dd = path.join(dir, 'when');
    fs.mkdirSync(dd);
    const S = new Function('fs', 'path', 'DATA_DIR', 'log', cls + '\nreturn Settings;')(fs, path, dd, { warn() {}, error() {} });
    fs.writeFileSync(path.join(dd, 'settings.json'), JSON.stringify({ tempUnit: 'F' }));
    const schema = [
        { key: 'tempUnit', label: 'Temperature unit', type: 'choice', default: 'c', options: [['c', 'Celsius'], ['f', 'Fahrenheit']], aliases: { C: 'c', F: 'f' } },
        { key: 'torqueUnit', label: 'Torque unit', type: 'choice', default: 'nm', options: [['nm', 'Nm'], ['kgm', 'kgm']] },
        { key: 'maxKgm', label: 'Torque gauge max', type: 'number', default: 100, steps: [50, 100], when: { torqueUnit: 'kgm' } },
        { key: 'showA', label: 'Tile A', type: 'choice', default: 'auto', options: [['auto', 'Auto'], ['off', 'Hide']], group: 'Tiles' },
        { key: 'showB', label: 'Tile B', type: 'choice', default: 'auto', options: [['auto', 'Auto'], ['off', 'Hide']], group: 'Tiles' },
        { key: 'names', label: 'Names', type: 'choice', default: 'en', options: [['en', 'English']], hidden: true },
        { key: 'advanced', label: 'Advanced settings', type: 'bool', default: false },
        { key: 'rate', label: 'Display rate', type: 'number', default: 10, steps: [5, 10], when: { advanced: true } },
    ];
    const st = new S(schema);
    assert.strictEqual(st.get('tempUnit'), 'f', 'a value saved as F reads as f');
    const { listSheet } = require(path.join(__dirname, '..', 'runtime', 'sheet.js'));
    const sh = listSheet(st, null, {});
    const labels = () => sh.rows().map((r) => r.label);
    assert.deepStrictEqual(labels(), ['Temperature unit', 'Torque unit', 'Tiles', 'Advanced settings'], 'kgm-only, grouped, hidden and advanced left out');
    st.set('torqueUnit', 'kgm');
    st.set('advanced', true);
    assert.deepStrictEqual(labels(), ['Temperature unit', 'Torque unit', 'Torque gauge max', 'Tiles', 'Advanced settings', 'Display rate'], 'offered once their "when" holds');
    // the group: one row that opens its settings; Back returns to it
    sh.focus = 3; sh.choose();
    assert.deepStrictEqual([sh.group, labels()], ['Tiles', ['Tile A', 'Tile B']]);
    sh.focus = 1; sh.choose();
    assert.strictEqual(sh.open.key, 'showB', 'a grouped setting opens its values');
    sh.sub = 1; sh.choose();
    assert.strictEqual(st.get('showB'), 'off');
    assert.deepStrictEqual([sh.back(), sh.group, sh.focus], [null, null, 3], 'Back: the main list, on the group');
    assert.strictEqual(sh.back(), 'close');
    // a switch that hides the setting the focus was on: the focus stays on the list
    sh.focus = 5; st.set('advanced', false);
    const r = new Proxy({}, { get: (o, k) => (k === 'extra' ? 0 : () => 40) });
    sh.draw(r, { bg: '#000', text: '#fff', dim: '#888', sel: '#00f' });
    assert.strictEqual(sh.focus, labels().length - 1);
    // the app's own rows (ctx.settingsRow) at the very bottom; one opens its sheet in the settings' place, whose
    // Back ('close', from the controller or a tap) returns to the settings, not out of them
    const child = { drawn: 0, moved: 0, draw() { this.drawn++; return [{ x: 0, y: 0, w: 10, h: 10, act: () => 'close' }]; }, move(d) { this.moved += d; }, press: () => null, back: () => 'close' };
    const sx = listSheet(st, null, { extra: () => [{ label: 'Logs', value: () => 'lately', open: () => child }] });
    const rows = sx.rows(), last = rows[rows.length - 1];
    assert.deepStrictEqual([last.label, last.value, last.kind], ['Logs', 'lately', 'more'], 'the extra row last');
    sx.focus = rows.length - 1; sx.choose();
    assert.strictEqual(sx.child, child, 'the row opens its sheet');
    sx.move(2);
    const tg = sx.draw(r, { bg: '#000', text: '#fff', dim: '#888', sel: '#00f' });
    assert.deepStrictEqual([child.drawn, child.moved, sx.focus], [1, 2, rows.length - 1], 'drawn and moved by the child');
    assert.strictEqual(await tg[0].act(), null, "a child tap's 'close': not out of the settings");
    assert.strictEqual(sx.child, null, 'back on the settings');
    sx.choose(); assert.strictEqual(await sx.back(), null); assert.strictEqual(sx.child, null, 'its Back: the settings');
    assert.strictEqual(sx.back(), 'close', 'then out');
    sx.group = 'Tiles'; assert(!sx.rows().some((x) => x.label === 'Logs'), 'not inside a group');
    // a child that throws while drawing: dropped (the error for display.js's log), the settings drawn next
    sx.group = null;
    const broken = { draw() { throw new Error('boom'); }, move() {}, press: () => null, back: () => 'close' };
    const sb = listSheet(st, null, { extra: () => [{ label: 'Logs', open: () => broken }] });
    sb.focus = sb.rows().length - 1; sb.choose();
    assert.throws(() => sb.draw(r, { bg: '#000', text: '#fff', dim: '#888', sel: '#00f' }), /boom/, 'its error goes up to be logged');
    assert.strictEqual(sb.child, null, 'the child dropped');
    sb.draw(r, { bg: '#000', text: '#fff', dim: '#888', sel: '#00f' });
    // an extra row whose list fails: the settings without it
    const sc = listSheet(st, null, { extra: () => { throw new Error('no rows'); } });
    assert(sc.rows().length > 0 && !sc.rows().some((x) => x.label === 'Logs'), 'a failing extra list: the settings still');
});

test('settings: a number kept in kW / °C shown in the unit chosen ("unitBy", issue #173)', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'mgu.js'), 'utf8').replace(/\r\n/g, '\n');
    const cls = src.match(/class Settings[\s\S]*?\n}\n/)[0];
    const dd = path.join(dir, 'unitby');
    fs.mkdirSync(dd);
    const S = new Function('fs', 'path', 'DATA_DIR', 'log', cls + '\nreturn Settings;')(fs, path, dd, { warn() {}, error() {} });
    const schema = [
        { key: 'powerUnit', label: 'Power unit', type: 'choice', default: 'kw', options: [['kw', 'kW'], ['hp', 'hp'], ['ps', 'PS']] },
        { key: 'tempUnit', label: 'Temperature unit', type: 'choice', default: 'c', options: [['c', 'Celsius'], ['f', 'Fahrenheit']] },
        { key: 'maxPower', label: 'Max power', type: 'number', unit: 'kW', unitBy: 'powerUnit', units: { hp: { unit: 'hp', mul: 1.34102 }, ps: { unit: 'PS', mul: 1.35962 } }, default: 215, steps: [200, 215] },
        { key: 'oilWarn', label: 'Oil temp warning', type: 'number', unit: '°C', unitBy: 'tempUnit', units: { f: { unit: '°F', mul: 1.8, add: 32 } }, default: 125, steps: [120, 125], labels: { 120: 'Low' } },
    ];
    const st = new S(schema);
    assert.deepStrictEqual([st.display('maxPower'), st.display('oilWarn')], ['215 kW', '125 °C']);
    st.set('powerUnit', 'hp'); st.set('tempUnit', 'f');
    assert.deepStrictEqual([st.display('maxPower'), st.display('oilWarn')], ['288 hp', '257 °F']);
    st.set('powerUnit', 'ps');
    assert.strictEqual(st.display('maxPower'), '292 PS');
    assert.strictEqual(st.get('maxPower'), 215, 'kept in kW');
    const { listSheet } = require(path.join(__dirname, '..', 'runtime', 'sheet.js'));
    const sh = listSheet(st, null, {});
    sh.focus = 2; sh.choose();
    assert.deepStrictEqual(sh.rows().map((r) => r.label), ['272 PS', '292 PS'], 'the value list in the unit chosen');
    sh.back();
    sh.focus = 3; sh.choose();
    assert.deepStrictEqual(sh.rows().map((r) => r.label), ['Low', '257 °F'], 'a value\'s own label stays');
});

test('a new scale keeps the uploads (the renderer keeps them), a new size sends them again', async () => {
    const t = await setup(), g = t.d.gpu;
    try {
        const pl = Object.assign({}, g.placement);
        g.sent.atlas.add(1); g.sent.ramp.add(2); g.sent.image.set(3, 1); g.sent.layer.add(4);
        g.place(Object.assign({}, pl, { scale: pl.scale * 0.9 }));
        assert.deepStrictEqual([g.sent.atlas.has(1), g.sent.ramp.has(2), g.sent.image.has(3)], [true, true, true], 'a new scale sends everything again');
        assert(!g.sent.layer.has(4), 'layers drawn at the old scale');
        g.place(Object.assign({}, pl, { w: pl.w - 8 }));
        assert.deepStrictEqual([g.sent.atlas.size, g.sent.ramp.size, g.sent.image.size], [0, 0, 0], 'a new size');
    } finally { t.end(); }
});

test('in front without the controller (another renderer held it at connect): connected again, the controller then', async () => {
    const t = await setup();
    try {
        // the renderer offering no controller on this connection, as when the Store's renderer held it
        let conns = 0, now = null;
        onConn = (c) => { conns++; now = c; c.send(X_READY, u32(1, 1, 7)); c.send(READY, u32(4, 1920, 720, 1)); };
        t.d.gpu.info.controller = false; t.d.ctlTryT = 0;
        t.c.send(X_STATE, u32(1, 0, 1));
        assert(await waitFor(() => conns === 1 && t.d.gpu.ready && t.d.gpu.info && t.d.gpu.info.controller, 3000), 'connected again at once, the controller offered');
        assert(await waitFor(() => t.d.gpu.grabbing, 1000), 'and taken');
        // not again within 30 s, nor with the controller there
        now.send(X_STATE, u32(1, 0, 1)); await sleep(200);
        assert.strictEqual(conns, 1, 'once');
        assert.strictEqual(t.d.ctlTries, 1, 'one try counted');
    } finally { t.end(); }
});

test('no controller gate: the car\'s FrontCCU messages drive the screen, north and west left to the HMI', async () => {
    const t = await setup();
    try {
        let fn = null, watched = 0;
        t.d.frontCcu({ watch: (iface, inst, h) => { watched++; fn = h.statusRotaryEncoderState; return Promise.resolve({}); } });
        const got = [], ccu = t.d._ccu.bind(t.d);
        t.d._ccu = (v) => { got.push(v); ccu(v); };
        t.d.gpu.info.controller = false; t.d.ctlTries = 3;
        t.c.send(X_STATE, u32(1, 0, 1));
        assert(await waitFor(() => fn, 1000), 'watched once in front without the controller');
        fn({ frontRotaryEncoderOperation: 7, frontRotaryEncoderPushButton: 'DREHGEBER_KURZ_GEDRUECKT', frontRotaryEncoderDeflection: 'WEST_KURZ_GEDRUECKT' });
        fn({ frontRotaryEncoderOperation: 8, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'SUED_KURZ_GEDRUECKT' });
        assert.deepStrictEqual(got.map((v) => [v.frontRotaryEncoderOperation, v.frontRotaryEncoderPushButton, v.frontRotaryEncoderDeflection]), [[7, 1, 0], [8, 0, 7]]);
        t.d.gpu.info.controller = true;
        fn({ frontRotaryEncoderOperation: 9, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        assert.strictEqual(got.length, 2, 'not with the gate\'s controller');
        t.c.send(X_STATE, u32(1, 0, 1)); await sleep(100);
        assert.strictEqual(watched, 1, 'one watch');
    } finally { t.end(); }
});

test('the gate\'s controller: the car\'s FrontCCU messages in between lose no knob step', async () => {
    const t = await setup();
    try {
        let fn = null;
        t.d.frontCcu({ watch: (iface, inst, h) => { fn = h.statusRotaryEncoderState; return Promise.resolve({}); } });
        t.d.gpu.info.controller = false; t.d.ctlTries = 3;
        t.c.send(X_STATE, u32(1, 0, 1));
        assert(await waitFor(() => fn, 1000), 'watched');
        t.d.gpu.info.controller = true;
        const steps = [];
        t.d._ring = () => [{ k: 'a' }, { k: 'b' }, { k: 'c' }, { k: 'd' }];
        t.d._focus = (p) => { t.d.focusKey = p && p.k; steps.push(p && p.k); };
        t.d._repaint = () => {};
        t.d.focusKey = 'a';
        for (const k of [10, 11, 12]) {
            t.d._ccu({ frontRotaryEncoderOperation: k, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
            fn({ frontRotaryEncoderOperation: k, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        }
        assert.deepStrictEqual(steps, ['b', 'c'], 'each step after the first moves the focus');
    } finally { t.end(); }
});

test('iDrive 8 (the Store\'s renderer offers no controller there): never connected again for it', async () => {
    const t = await setup();
    try {
        let conns = 0;
        onConn = () => { conns++; };
        t.d.gpu.screen = { w: 2880, h: 960 }; t.d.gpu.info.controller = false; t.d.ctlTryT = 0; t.d.ctlTries = 0;
        t.d._ctlRetry(t.d.gpu);
        await sleep(300);
        assert.strictEqual(conns, 0, 'no new connection');
        assert.strictEqual(t.d.ctlTries, 0, 'no try counted');
    } finally { t.end(); }
});

/* signals.js: one native call at a time, method calls (urgent: UDS) ahead of the watch() set-ups waiting, and never
 * so many urgent calls in a row that the set-ups are shut out. A copy of signals.js, with its interface configs in
 * someipdefs/ next to it, against a stand-in for the native someip module that logs each native call as the queue
 * lets it through: 'call', 'build <interface>', 'avail <interface>', 'sub <field>'. */
const URGENT_RUN = 4;
function signalsWithFakeNative() {
    const app = path.join(dir, 'signals-' + cases.length + '-' + Date.now()), kit = path.join(app, 'javascript', 'kit');
    fs.mkdirSync(kit, { recursive: true });
    fs.mkdirSync(path.join(app, 'someipdefs'));                      // signals.js DIRS: kit/../../someipdefs
    ['test.Uds', 'test.Cds', 'test.Gear'].forEach((n) =>
        fs.writeFileSync(path.join(app, 'someipdefs', n.replace(/\./g, '_') + '.json'), JSON.stringify({ name: n, fields: {} })));
    const file = path.join(kit, 'signals.js');
    fs.copyFileSync(path.join(__dirname, '..', 'runtime', 'signals.js'), file);
    const log = [];
    const native = (what, v) => { log.push(what); return new Promise((r) => setImmediate(() => r(v))); };
    const fake = {
        buildProxy: (cfg) => native('build ' + cfg.name, {
            init: () => Promise.resolve(),
            callMethod: () => native('call', {}),
            subscribeToAvailability: () => { log.push('avail ' + cfg.name); return null; },
            subscribe: (o) => native('sub ' + o.name),
            isAvailable: () => true,
            getValue: () => Promise.resolve({}),
        }),
    };
    const Module = require('module'), load = Module._load;
    Module._load = function (request) { return request === 'someip' ? fake : load.apply(this, arguments); };
    try { return { sig: require(file), log }; } finally { Module._load = load; }
}

test('signals: a method call goes ahead of the watch() set-ups waiting', async () => {
    const { sig, log } = signalsWithFakeNative();
    const uds = await sig.proxy('test.Uds', '1');
    log.length = 0;
    const watches = ['test.Cds', 'test.Gear'].map((n) => sig.watch(n, '1', { a: () => {}, b: () => {} }));
    await sig.call(uds, 'read');
    // (the first set-up was already running when the call came)
    assert(log.indexOf('call') === 1, 'the call ran as native call ' + (log.indexOf('call') + 1) + ': ' + log.join(', '));
    const w = await Promise.all(watches);
    assert(w.every((x) => !x.error && x.available), JSON.stringify(w.map((x) => x.error)));
});

test('signals: watch() set-ups still go while method calls keep the urgent lane full', async () => {
    const { sig, log } = signalsWithFakeNative();
    const uds = await sig.proxy('test.Uds', '1');
    log.length = 0;
    // three UDS readers, each asking again as soon as its answer comes: the urgent lane is never empty
    let stop = false, calls = 0;
    const reader = async () => { while (!stop && calls < 400) { calls++; await sig.call(uds, 'read'); } };
    const readers = [reader(), reader(), reader()];
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    const from = log.length;
    const w = await sig.watch('test.Cds', '1', { rpm: () => {}, gear: () => {} });
    stop = true;
    await Promise.all(readers);
    assert(!w.error && w.available, 'watch: ' + w.error);
    // its set-ups in order (the proxy, its availability, a subscribe per field), each after at most URGENT_RUN calls
    const after = log.slice(from), runs = [];
    let run = 0;
    after.forEach((x) => { if (x === 'call') run++; else { runs.push(run); run = 0; } });
    assert.deepStrictEqual(after.filter((x) => x !== 'call'), ['build test.Cds', 'avail test.Cds', 'sub rpm', 'sub gear']);
    assert(runs.every((n) => n <= URGENT_RUN), 'calls in a row before each set-up: ' + runs.join(', ') + ' (at most ' + URGENT_RUN + ')');
    assert(calls < 40, 'the watch done within ' + calls + ' calls');
});

(async () => {
    await new Promise((r) => server.listen(process.env.MGU_RENDERD_SOCKET, r));
    let failed = 0;
    for (const [name, fn] of cases) {
        try { await fn(); console.log('ok    ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + e.message.split('\n')[0]); }
    }
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(failed ? failed + ' of ' + cases.length + ' failed' : 'runtime: all ok');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
