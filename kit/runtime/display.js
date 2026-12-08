'use strict';
/**
 * display.js - where an app's drawn screen goes.
 *
 * Apps draw each frame on ctx.canvas(W, H) (a record.js Recorder) and hand it to
 * ui.image(name, canvas). Then:
 *
 *   GPU path (mgu-renderd running): the recording goes to the renderer, which draws it on
 *   its own surface right over the app's area of the HMI screen, at display rate. ctx.loop
 *   is then paced by the renderer (one frame per screen refresh, up to 60 fps). The
 *   HMI's own image component only gets a plain background once.
 *
 *   Software path (no renderer): the recording is played into a canvas.js Canvas and handed
 *   to the HMI as a PNG, as before (a few frames per second).
 *
 * Layout (setting "layout"):
 *   full      (default) the renderer's surface covers the whole screen right of the HMI's back
 *             arrow. Up top, in the HMI's title strip, a compact header with the app's name and
 *             its page tabs (G.frame); right of it the strip is see-through, so the HMI's own
 *             status (radio station, phone signal, clock, mic, profile) shows. At the bottom a slim 48 px button bar drawn by the kit in
 *             place of the HMI's 120 px one: each label sits over the HMI button under it, so
 *             taps and controller presses land on the right one, and the HMI's focus events
 *             (Focusable=3 bar buttons) light up the button the iDrive controller is on. The
 *             page content is scaled up into everything in between.
 *   standard  the HMI's own title and bar; the renderer covers only the app's image area.
 *
 * Tabs: on a renderer that routes touch (mgu-render), the app's header and page are claimed and
 * a tap on a tab calls the app's ctx.onTab(i); the back column and the HMI's status icons still
 * go to the HMI.
 *
 * mgu-render/1 (the Store's renderer), full-screen layout: the kit runs the screen itself. The
 * header, page and slim bar are claimed (a tap on a bar button presses it here, so the HMI never
 * takes the screen away), and the iDrive controller is held while the screen shows: turning moves
 * along the page tabs and then the bar buttons, press opens the tab or presses the button.
 * Sheets (sheet.js: the settings, cards) are drawn over the page and take the controller and
 * touch while open (a finger drags their lists); push left goes back. Doom ("chrome": false)
 * keeps the upstream dialect. Should the renderer's foreground gate not have the app in front
 * while its screen shows, the app draws in the HMI's own image meanwhile (blocked).
 */
const { Recorder, play } = require('./record');
const { Canvas } = require('./canvas');
const { RenderClient } = require('./renderd');
const G = require('./gauges');
const { drawCredit } = require('./credits');

// FrontCCU deflection: short / long push per direction (DREHGEBER enums as numbers)
const TILT = { 1: 'N', 2: 'N', 4: 'E', 5: 'E', 7: 'S', 8: 'S', 10: 'W', 11: 'W' };
// FrontCCU by name (the SDK's) or number: the push button pressed, and the tilts (TILT's numbers)
const CCU_PRESS = { KEINE_BETAETIGUNG: 0, DREHGEBER_KURZ_GEDRUECKT: 1, DREHGEBER_LANG_GEDRUECKT: 2 };
const CCU_TILT = { MITTELSTELLUNG: 0, NORD_KURZ_GEDRUECKT: 1, NORD_LANG_GEDRUECKT: 2, OST_KURZ_GEDRUECKT: 4, OST_LANG_GEDRUECKT: 5,
    SUED_KURZ_GEDRUECKT: 7, SUED_LANG_GEDRUECKT: 8, WEST_KURZ_GEDRUECKT: 10, WEST_LANG_GEDRUECKT: 11 };
const PAGE = { w: 1600, h: 520 };
// bar buttons that only turn pages (Next page, Previous page)
const PAGER = ['BTN_PAGE', 'BTN_PREV'];
// px between the header (and the screen's bottom) and a page with no bar under it
const PAGE_GAP = 6;
// the HMI's bar hidden this long after the last touch (setting "barHide")
const BAR_IDLE_MS = Number(process.env.MGU_BAR_IDLE_MS) || 5000;

/* HMI geometry on the 1920 x 720 centre display (measured on the unit's HMI) */
const HMI7 = {
    screen: { w: 1920, h: 720 },
    img: { x: 124, y: 82, w: 1600, h: 520 },   // canvas screen's image component
    // bar buttons: from x 132, each as wide as its label + 180 px. The label's width in the HMI
    // font = our 'label' font at 40 px x 1.465 (measured: "Next page" 412, "Previous page" 507,
    // "Settings" 370 px wide)
    btn: { x: 132, pad: 180, size: 40, k: 1.465 },
    left: 84,                                   // the HMI's back arrow column (x 0..84): kept see-through
    barTop: 596,                                // top of the HMI's own button bar (its 2 px edge line; body from 600)
    colEnd: 530,                                // the back arrow column shows the HMI down to here (home, back arrow)
    headBg: '#000000',                          // the HMI's title / status strip
    status: { x: 1340, h: 76 },                 // status icons top right (notifications .. clock)
};
/* iDrive 8 (Hmi8, 2880 x 960; mgu-render tells apps that size there): the app goes in the area under the HMI's
 * status bar the renderer reports (X_READY; its default 0,76 2880x764 here), no back arrow column, no HMI status
 * icons in it to keep clear. Not measured on a car yet. */
const HMI8 = Object.assign({}, HMI7, {
    screen: { w: 2880, h: 960 },
    area: { x: 0, y: 76, w: 2880, h: 764 },
    img: { x: 0, y: 76, w: 2880, h: 764 },
    left: 0,
    colEnd: 0,
    status: { x: 2880, h: 0 },
});
/* the geometry for the screen the renderer reports; the current one in HMI (set by Display._place) */
const geometryFor = (scr) => (scr && scr.w === HMI8.screen.w && scr.h === HMI8.screen.h ? HMI8 : HMI7);
let HMI = HMI7;
/* full-screen layout, in the surface's pixels (it covers the whole screen) */
const FULL = {
    headH: 80,                                  // header in the HMI's title strip
    barH: 48,                                   // slim button bar
    // part of the app's 1600 x 520 drawing shown: the tab bar (y < 38) moves to the header and
    // the side margins are trimmed a little, so the content can be scaled up further
    src: { x: 12, y: 38, w: 1576, h: 482 },
};
const LAYOUTS = ['full', 'standard', 'map'];
// in-page over the whole screen ("embed": "full", the renderer's whole-screen template): BMW's title strip, home button to status icons with its
// line under them, is this high over the box's top (measured on a G26's calibration picture); the app's layout starts there
const EMBED_STRIP = 88;
// in-page: a dropped connection to the renderer gets this long to come back before the screen leaves its in-page state
const EMBED_GRACE_MS = Number(process.env.MGU_EMBED_GRACE_MS) || 10000;
const CTL_RETRIES = 3, CTL_RETRY_MS = 30000;   // connecting again for the controller (_ctlRetry)

// the HMI's page animation when a screen opens (the picture shows after it)
const SHOW_DELAY_MS = 350;

/* A frame's words copied into a store kept for it (grown as needed), not a new array each frame: at 30 fps each copy
 * was ~17 KB of garbage a frame, which Node 8 frees late (3.1.4). The view returned is valid until the next copy. */
function copyInto(store, u32) {
    if (!store.a || store.a.length < u32.length) store.a = new Uint32Array(Math.max(u32.length, store.a ? store.a.length * 2 : 0));
    store.a.set(u32);
    return store.a.subarray(0, u32.length);
}

class Display {
    constructor(ui, log, spec, settings, themeFn) {
        this.ui = ui; this.log = log; this.spec = spec; this.settings = settings; this.theme = themeFn;
        this.gpu = null;
        this.state = null;                 // canvas screen shown by the renderer (first canvas screen)
        this.recorders = new Map();
        this.lastWords = null; this.lastSent = 0;
        this.lastStore = {}; this.keepStore = {}; this.appStore = {};   // copyInto: the last frame sent, kept, the app's own
        this.pressed = null; this.pressedT = 0;   // last pressed bar button (flash)
        this.focused = null;                         // bar button the iDrive controller is on
        this.labels = {};                            // bar labels the app changed (ui.text)
        this.barOff = 0;                             // how far the HMI has scrolled its bar left
        this.tickHandlers = [];
        this.layoutHandlers = [];                    // ctx.onLayout: where the frame goes changed
        this.bgShown = null;
        this.place = null;
        this.frames = 0; this.jsMs = 0; this.statT = Date.now();
        this.sheet = null;                           // sheet.js page drawn over the app's (openSheet)
        this.ccuLast = null;                         // last controller state (knob counter, press, push), the renderer's
        this.ccuCarLast = null;                      // the same from the car's own messages (FrontCCU, frontCcu())
        this.ownHidden = new Set();                  // more bar buttons left out where the kit runs the screen (hideButton)
        G.onConfirm(() => { this.lastWords = null; this.tickHandlers.forEach((fn) => fn()); });   // a reset asks / runs out
        const canvasScreens = (spec.screens || []).filter((s) => s.kind === 'canvas');
        this.screen = canvasScreens[0] || null;
        if (!this.screen) return;
        this.ui.onVisible((name, v) => {
            if (name === 'SETTINGS') { this._syncVisible(); if (!v) this._lost(); return; }
            if (name !== this.screen.name) return;
            if (v) { this.barOff = 0; this._activity(); }   // the HMI builds the screen afresh (the bar shown)
            if (!v) this.closeSheet();
            this._syncVisible();
        });
        if (this.ui.onFocus) this.ui.onFocus((name) => { if (name === this.screen.name) { this._syncVisible(); this._lost(); } });
        settings.onChange((k) => {
            if (k === 'layout' || k === 'renderer') this.closeSheet();
            if (k === 'layout') { this._place(); this.lastWords = null; }
            if (k === 'theme') this.bgShown = null;
            if (k === 'renderer') this._mode();
            if (k === 'barHide' || k === 'layout') { this.barIdle = false; this.barT = Date.now(); this._hmiBar(); }
        });
        this.barIdle = false; this.barT = Date.now();
        const barTimer = setInterval(() => this._barTick(), 1000);
        if (barTimer.unref) barTimer.unref();
        this._mode();
        // slim bar: light the button the controller is on (HMI focus events) and flash on press
        (this.screen.buttons || []).forEach((b) => {
            const c = ui.rhmi && ui.rhmi.getByName(b[0]);
            if (!c || !c.on) return;
            // the bar is redrawn here at once: apps that draw only when their data changes
            // (Fault Scanner) would otherwise leave the highlight behind
            // the controller is on this screen's buttons, so no popup covers it: if the HMI never said
            // "focus back" after a popup (seen after an update + HMI restart: only the bar showed until
            // Settings and back), take this as the screen having focus again
            const inFront = () => { if (this.ui._setFocus) this.ui._setFocus(this.screen.name, true); };
            c.on('action', () => {
                inFront();
                this._activity();               // (the bar hidden while idle: a press keeps it)
                this._syncVisible();            // a tap on the bar went to the HMI: the renderer hid us
                this.pressed = b[0]; this.pressedT = Date.now(); this._repaint();
                setTimeout(() => this._repaint(), 320);              // end of the press flash
            });
            c.on('focus', (ev) => {
                if (!ev || typeof ev.value !== 'boolean') return;          // (row-only events)
                if (ev.value) { inFront(); this._activity(); this.focused = b[0]; this.focusTab = null; this.focusKey = 'bar:' + b[0]; this._scroll(); } else if (this.focused === b[0]) this.focused = null;
                this._repaint();
            });
        });
    }

    /** Start / stop the GPU path for the 'renderer' setting; wait for the socket if it isn't there yet. */
    _mode() {
        const want = (process.env.MGU_RENDERER || this.settings.get('renderer') || 'auto') !== 'software';
        if (this.poll) { clearInterval(this.poll); this.poll = null; }
        if (!want) {
            if (this.gpu) { this.gpu.show(false); this.gpu.close(); this.gpu = null; this.place = null; this._lost(); }
            this.log.info('display: software rendering (setting)');
            return;
        }
        if (this.gpu) return;
        const file = process.env.MGU_RENDERD_FILE;       // testing: write the stream for mgu-renderd --replay
        if (file || RenderClient.available()) { this._startGpu(file); return; }
        this.log.info('display: no mgu-renderd socket - software rendering until it appears');
        this.poll = setInterval(() => {
            if (RenderClient.available()) { clearInterval(this.poll); this.poll = null; this._startGpu(); }
        }, 5000);
    }

    _startGpu(file) {
        // mgu-render/1 for every app that draws no pixel images (Doom: "chrome": false)
        const native = this.screen.chrome !== false && process.env.MGU_RENDERD_PROTO !== 'upstream';
        const gpu = this.gpu = new RenderClient(this.spec.id, this.log, Object.assign({ native }, file ? { file } : {}));
        gpu.on('ready', () => {
            if (this.gpu !== gpu) return;
            clearTimeout(this.embedGrace); this.embedGrace = null;
            // in-page drawing (mgu-render's page template) for a screen that has an in-page state, while offered
            // ("embed": "full": the whole-screen template where offered, else the page box's)
            this.embedFull = this._embedOK(true);
            this.embedOn = this.embedFull || this._embedOK(false);
            this.embedTitleShown = null;            // (the in-page state's title written again)
            gpu.mode(this.embedFull ? 'full' : this.embedOn ? 'embed' : 'layer');
            if (this.ui.useEmbed) Promise.resolve(this.ui.useEmbed(this.embedOn, this.embedFull)).catch((e) => this.log.warn('in-page: ' + e));
            this._place(); this._syncVisible(); this._grab(); this._frontCcuWanted();
        });
        gpu.on('tick', () => { if (this.gpu === gpu) { this.tickT = Date.now(); this.tickHandlers.forEach((fn) => fn()); } });
        gpu.on('close', () => {
            if (this.gpu !== gpu) return;
            clearTimeout(this.frontTimer); this.blocked = false;
            // the in-page state shows nothing without the renderer, but a closed connection is mostly back at once (the
            // renderer sent the app to another one and it came back, or it restarted): the in-page state stays for
            // EMBED_GRACE_MS, and only then the screen's own state (the HMI's image) again - switching each time showed
            // a black page for 4 s, three times after each start on a G26
            if (this.embedOn) {
                clearTimeout(this.embedGrace);
                this.embedGrace = setTimeout(() => {
                    this.embedGrace = null;
                    if (this.gpu !== gpu || gpu.ready || !this.embedOn) return;
                    this.log.warn('display: the renderer is still away: the screen over the HMI again');
                    this.embedOn = this.embedFull = false;
                    if (this.ui.useEmbed) Promise.resolve(this.ui.useEmbed(false)).catch(() => {});
                    this._lost();
                }, EMBED_GRACE_MS);
                return;
            }
            this._lost();
        });
        gpu.on('stats', (s) => { this.gpuStats = s; });
        // mgu-render/1: the renderer shows the app only while its foreground gate has it in front. A screen
        // that stays shown here while the gate says otherwise (seen: a leftover install claiming the same
        // RHMI uuid, which the gate then ignores) is drawn in the HMI's own image until the gate agrees.
        gpu.on('state', (st) => {
            if (this.gpu !== gpu) return;
            clearTimeout(this.frontTimer);
            if (st.front) {
                this._ctlRetry(gpu);
                this._frontCcuWanted();
                if (this.blocked) { this.blocked = false; this.log.info('display: renderer has the app in front again'); this.lastWords = null; this._syncVisible(); this._grab(); this._hmiBar(); }
                return;
            }
            this.frontTimer = setTimeout(() => {
                if (this.gpu !== gpu || gpu.onScreen || this.blocked || !this._shown()) return;
                this.blocked = true;
                this.log.warn('display: the renderer does not have this app in front while its screen shows - drawing in the HMI (journalctl -u mgu-render says why)');
                this.closeSheet();
                this._grab();
                this._lost();                       // (shows the HMI's bar again)
            }, 1500);
        });
        gpu.on('ccu', (v) => { if (this.gpu !== gpu) return; if (this.onCcu && !this.own()) this.onCcu(v); else this._ccu(v); });
        gpu.on('touch', (phase, x, y) => { if (this.gpu === gpu) this._touch(phase, x, y); });
        // the HMI was touched outside the tabs: shown again unless that left the screen
        gpu.on('closed', () => setTimeout(() => { if (this.gpu === gpu) this._syncVisible(); }, 700));
        G.onLayerDrop((id) => { if (this.gpu) this.gpu.dropLayer(id); });
        gpu.connect();
        if (this.grabbing) gpu.grab(true);
    }

    /**
     * In front without the controller: the renderer offers it only if no other renderer held it when this app
     * connected (the Store's open while this app restarts after its update: seen on the car, the controller then
     * never reached the app). Connected again, at most CTL_RETRIES times, CTL_RETRY_MS apart, so it asks again;
     * a head unit whose HMI has no controller gate stays without after those. Never on iDrive 8: the Store's
     * renderer there has no controller to offer (the gate is iDrive 7's HMI only), so every connection would go
     * again, the picture gone for a moment and every resource uploaded again each time.
     */
    _ctlRetry(gpu) {
        const now = Date.now();
        if (geometryFor(gpu.screen) !== HMI7) return;
        if (!gpu.native || !gpu.info || gpu.info.controller || !this.ownable() || (this.ctlTries || 0) >= CTL_RETRIES || now - (this.ctlTryT || 0) < CTL_RETRY_MS) return;
        this.ctlTries = (this.ctlTries || 0) + 1; this.ctlTryT = now;
        if (gpu.reconnect()) this.log.info('display: in front without the controller, connecting to the renderer again (' + this.ctlTries + '/' + CTL_RETRIES + ')');
    }

    /**
     * The car's own controller messages (FrontCCU), for a screen the kit runs while the renderer has no controller
     * to give (no controller gate in the HMI, or the gate dropped by mgu-inputgate's boot guard): the knob and press,
     * and the tilts east and south. The HMI gets them too and takes north (its menu) and west (BACK) itself, so those
     * are left to it. Watched from the first time they are needed (upstream 6220d1f, 0f40f3a).
     */
    frontCcu(signals) { this.ccuSignals = signals; }
    _frontCcuWanted() {
        const g = this.gpu;
        if (!this.ccuSignals || this.ccuWatch || !g || !g.native || !g.info || g.info.controller || this.onCcu || !this.own()) return;
        this.ccuWatch = true;
        const num = (v, names) => (typeof v === 'number' ? v : names[v] !== undefined ? names[v] : 15);
        Promise.resolve(this.ccuSignals.watch('de.bmw.infotainment.controlelements.FrontCCU', '1', {
            statusRotaryEncoderState: (v) => {
                const gg = this.gpu;
                if (!v || !gg || (gg.info && gg.info.controller) || this.onCcu || !this.own() || !this._shown()) { this.ccuCarLast = null; return; }
                const df = num(v.frontRotaryEncoderDeflection, CCU_TILT);
                this._ccu({ frontRotaryEncoderOperation: v.frontRotaryEncoderOperation, frontRotaryEncoderPushButton: num(v.frontRotaryEncoderPushButton, CCU_PRESS),
                    frontRotaryEncoderDeflection: TILT[df] === 'N' || TILT[df] === 'W' ? 0 : df }, 'car');
            },
        }, this.log)).then((s) => this.log.info('display: the car\'s controller messages ' + (s && s.error ? 'unavailable: ' + s.error : 'in use (no controller gate)')),
            (e) => this.log.warn('display: the car\'s controller messages: ' + (e && e.message)));
    }

    /** the iDrive controller to this app alone while on (GPU renderer + mgu-inputgate.so needed) */
    grab(on) {
        this.grabbing = !!on;
        this._grab();
    }
    /** held: the app asked (grab), or the kit runs the screen (own) and the HMI has the controller gate */
    _grab() {
        if (!this.gpu) return;
        const gate = !this.gpu.native || !this.gpu.info || this.gpu.info.controller;
        this.gpu.grab(this.grabbing || (this.own() && gate && !process.env.MGU_NO_GRAB));
    }

    /**
     * In-page drawing usable now, on the whole screen (full) or in the page box: the screen has that in-page state
     * (app.json "embed": true, the page box's; "full", both: build.py), the renderer offers its template (loaded) and
     * its box is a screen's width. MGU_NO_EMBED=1: never (layer, as before).
     */
    _embedOK(full) {
        const e = this.ui.embed, b = this._embedBox(full);
        return !!(b && e && (full ? e.full : e.page) && this.screen && this.screen.embed && (!full || this.screen.embed === 'full') &&
            process.env.MGU_NO_EMBED !== '1' && b[2] >= 1000 && b[3] >= 400);
    }
    /** The in-page box: the renderer's whole-screen template's (info.fullBox) or its page box's (info.embedBox); no
     *  argument: the one in use. null: not offered now (that template isn't loaded). */
    _embedBox(full) {
        const g = this.gpu, i = g && g.native && g.info;
        if (!i) return null;
        return (full === undefined ? this.embedFull : full) ? (i.full && i.fullBox) || null : (i.embed && i.embedBox) || null;
    }
    /** In-page with the whole screen (the renderer's whole-screen template): BMW's title strip lies over the box's top,
     *  so the app's layout starts under it (px). 0: the box starts under the strip already. */
    _embedTop() {
        const b = this.embedOn && this._embedBox();
        return b && b[1] < HMI.img.y && b[1] + b[3] > HMI.img.y + 200 ? EMBED_STRIP - b[1] : 0;
    }
    /** The placement the renderer gets: the app's (laid out under BMW's strip in-page) moved down by that strip. */
    _dev(pl) {
        const top = pl.embedTop || 0;
        return top ? Object.assign({}, pl, { y: pl.y - top, h: pl.h + top, oy: pl.oy + top }) : pl;
    }

    /**
     * In-page: BMW's own title in its strip names what shows - the page (its tab's name), or the open sheet's title
     * (Settings) - as on BMW's pages. Written only when it changes.
     */
    _embedTitle() {
        if (!this.embedOn || !this.ui.embed || !this.ui.text) return;
        const ti = this.tabInfo || {}, tab = ti.tabs && ti.sel >= 0 ? ti.tabs[ti.sel] : null;
        const title = String((this.sheet && this.sheet.title) || tab || this.screen.title || this.spec.title || '');
        if (!title || title === this.embedTitleShown) return;
        this.embedTitleShown = title;
        Promise.resolve(this.ui.text(this.ui.embed.state + '_TITLE', title)).catch((e) => this.log.warn('in-page title: ' + e));
    }

    /** The kit runs the screen: mgu-render/1 with touch, full-screen layout. */
    own() { return !!(this.gpu && this.gpu.ready && !this.blocked && this.gpu.native && this.gpu.touch && this.place && this.place.full); }
    /** own() but for the placement, which depends on it (the bar's height): the renderer and layout allow it. */
    ownable() {
        const g = this.gpu;
        const h = geometryFor(g && g.screen);
        return !!(g && g.ready && g.native && g.touch && (this.embedOn || this.layout() === 'full' || this.layout() === 'map') && g.screen.w === h.screen.w && g.screen.h === h.screen.h);
    }
    /** Settings is the header's last tab where the kit runs the screen (the app has a Settings button). */
    hasSettings() { return !!(this.screen && (this.screen.buttons || []).some((b) => b[0] === 'BTN_SETTINGS')); }
    /**
     * Map style (layout "map", as BMW's map): the full layout without tabs in the header - it names the page shown;
     * the app moves between its pages and opens Settings itself (side bars), ctx.openSettings().
     */
    mapStyle() { return this.layout() === 'map' && this.own(); }
    /** The header's tabs: the app's, then Settings. { tabs, sel, badges, settings: index or -1 } */
    _tabList() {
        const base = this.tabInfo || { tabs: [], sel: -1, badges: [] };
        // map style: the app's pages in the HMI's top strip too (Cockpit 2.9.2, on a G26: "more slick"), between its home
        // button and its status box - no name, no Settings (the app's side bar has it)
        if (this._embedMap()) return { tabs: [], sel: -1, badges: [], settings: -1 };
        if (this.mapStyle()) return { tabs: (base.tabs || []).slice(), sel: this.sheet ? -1 : base.sel, badges: base.badges || [], settings: -1 };
        const tabs = (base.tabs || []).slice();
        const settings = this.own() && this.hasSettings() ? tabs.push('Settings') - 1 : -1;
        const sel = this.sheet && this.sheet.settings ? settings : this.sheet ? -1 : base.sel;
        return { tabs, sel, badges: base.badges || [], settings };
    }
    /** Open header tab i: the app's page, or the settings (Settings tab). */
    _openTab(i) {
        const tl = this._tabList();
        if (i === tl.settings) { if (!(this.sheet && this.sheet.settings)) this._click('BTN_SETTINGS'); return; }
        const closed = !!this.sheet;
        this.closeSheet();
        if (this.onTab) try { Promise.resolve(this.onTab(i, closed)).catch((e) => this.log.error('tab', e)); } catch (e) { this.log.error('tab', e); }
    }
    /**
     * What the controller's knob goes through, in order: the header's tabs, the page's targets, the bar. A
     * scrolling page is one more place, before its targets; with cv.scroll = { y, bar } (a list on the page that
     * scrolls, from y down) after the targets that end over y (the page's buttons over the list).
     */
    _ring() {
        const tl = this._tabList();
        const tabs = tl.tabs.length > 1 || tl.settings >= 0 ? tl.tabs.map((x, i) => ({ k: 'tab:' + i, tab: i })) : [];
        const scroll = this.pageScroll && this.onScroll ? [{ k: 'scroll', scroll: true }] : [];
        const tgts = (this.pageTargets || []).map((q) => ({ k: 'tgt:' + q.key, tgt: q }));
        const top = this.pageScroll && this.pageScroll.y != null ? this.pageScroll.y : -Infinity;
        const over = tgts.filter((p) => p.tgt.y + p.tgt.h <= top);
        return tabs.concat(over, scroll, tgts.filter((p) => over.indexOf(p) < 0), this.buttons().map((b) => ({ k: 'bar:' + b.id, bar: b.id })));
    }
    /** HMI back (the controller pushed left): the app's screen closes as with the HMI's back arrow. */
    _back() {
        this.log.info('display: back (controller pushed left)');
        Promise.resolve(this.ui.close(this.screen.name)).catch((e) => this.log.warn('back: ' + e));
    }
    /** The app's Settings, as its Settings button opens them (map style: from the app's own side bar). */
    openSettings() { if (this.hasSettings()) this._click('BTN_SETTINGS'); }
    /** A sheet can be shown now (else the app falls back to the HMI's own screens). */
    canSheet() { return this.own() && this.active(); }

    /** Draw sheet over the page until it closes (sheet.js). false: not possible now. */
    openSheet(sheet) {
        if (!this.canSheet()) return false;
        if (!this.sheet) this.saved = this.app;          // the app's last frame, back when the sheet closes
        this.sheetHead = false;
        this.sheet = sheet; this.sheetDown = -1;
        if (!this.sheetTimer) this.sheetTimer = setInterval(() => this._paintSheet(), 33);   // scrolling glides
        this._paintSheet();
        this._embedTitle();
        return true;
    }
    closeSheet() {
        if (!this.sheet) return;
        const sh = this.sheet;
        this.sheet = null; this.sheetTargets = null; this.sheetHead = false;
        if (this.sheetTimer) { clearInterval(this.sheetTimer); this.sheetTimer = null; }
        this._embedTitle();
        if (this.saved) { this.app = this.saved; this.saved = null; }
        this.lastWords = null;
        this._repaint();
        this.tickHandlers.forEach((fn) => fn());         // the app draws its next frame
        if (sh.onClose) try { sh.onClose(); } catch (e) { this.log.error(e); }
    }
    /** Run fn (the sheet's press, back or a target's act; from the socket's data handler) and act on what it returns. */
    _sheetResult(fn) {
        let res;
        try { res = fn(); } catch (e) { res = Promise.reject(e); }
        Promise.resolve(res).then((v) => { if (v === 'close') this.closeSheet(); else this._paintSheet(); })
            .catch((e) => { this.log.error('sheet', e); this._paintSheet(); });
    }
    _paintSheet() {
        if (!this.sheet) return;
        if (!this.active() || !this.place.full) return;
        const L = this.last, sc = this.place.scale;
        if (!L) return;
        const r = this.sheetRec && this.sheetRec.textScale === sc ? this.sheetRec : (this.sheetRec = new Recorder(PAGE.w, PAGE.h, { textScale: sc }));
        r.reset();
        r.extra = this.place.extra || 0;
        let targets = [];
        try { targets = this.sheet.draw(r, this.theme()) || []; } catch (e) { this.log.error('sheet draw', e); }
        this.sheetTargets = targets;
        // the header keeps the app's tabs (Settings lit for the settings): a tab leaves the sheet for that page
        this.app = {
            name: L.name, softImage: L.softImage, w: r.w, h: r.h, textScale: sc, words: new Uint32Array(r.words()),
            atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []),
            tabs: this.tabInfo || { tabs: [], sel: -1, badges: [] }, reaches: r.extraUsed,
        };
        this._send(L.name, this._compose(), L.softImage, false);
        this._claimTabs(this.chromeRec.tabRects, null);
    }

    /** Press bar button id, as the HMI does for a tap or the controller's press. */
    _click(id) {
        const c = this.ui.rhmi && this.ui.rhmi.getByName(id);
        if (!c || !c.emit) return;
        if (this.sheet && !this.sheet.keepOnBar) this.closeSheet();
        c.emit('action', {});
    }

    /** The controller (held by the kit): knob, press and push, from the renderer. */
    _ccu(v, from) {
        const k = Number(v.frontRotaryEncoderOperation), pb = Number(v.frontRotaryEncoderPushButton), df = Number(v.frontRotaryEncoderDeflection);
        // each source its own last state: the car's messages (from 'car') keep coming while the renderer's are used
        const last = from === 'car' ? 'ccuCarLast' : 'ccuLast', L = this[last];
        this[last] = { k, pb, df };
        if (pb === 15 && df === 15) return;              // no controller behind it
        let d = L ? ((k - L.k + 32768) & 0xffff) - 32768 : 0;
        if (Math.abs(d) > 64) d = 0;                     // a counter reset
        const down = (x) => x === 1 || x === 2;
        const press = down(pb) && !(L && down(L.pb));
        const tilt = TILT[df] && !(L && TILT[L.df] === TILT[df]) ? TILT[df] : null;
        const tl = this._tabList(), here = Math.max(0, tl.sel >= 0 ? tl.sel : tl.settings);
        if (this.sheet) {
            // pushed up: the header's tabs (the knob along them, press opens one); pushed down: back to the sheet
            if (tilt === 'N' && !this.sheetHead && tl.tabs.length && (!this.sheet.top || this.sheet.top())) { this.sheetHead = true; this._focus({ k: 'tab:' + here, tab: here }); this._paintSheet(); return; }
            if (!this.sheetHead && (tilt === 'N' || tilt === 'S')) { this.sheet.move(tilt === 'N' ? -1 : 1); this._paintSheet(); return; }
            if (this.sheetHead) {
                if (tilt === 'S') { this.sheetHead = false; this._focus(null); this._paintSheet(); return; }
                if (tilt === 'E' || tilt === 'W') d = tilt === 'E' ? 1 : -1;
                if (d) { const i = Math.max(0, Math.min(tl.tabs.length - 1, (this.focusTab != null ? this.focusTab : here) + d)); this._focus({ k: 'tab:' + i, tab: i }); this._paintSheet(); }
                if (press && this.focusTab != null) { this.sheetHead = false; this._openTab(this.focusTab); }
                return;
            }
            if (d) { this.sheet.move(d); this._paintSheet(); }
            if (press) this._sheetResult(() => this.sheet.press());
            if (tilt === 'W') this._sheetResult(() => this.sheet.back());
            return;
        }
        // pushed up / down / left / right: the app first (ctx.onTilt: true = taken, a page button's key = taken and the
        // knob onto that button once it is drawn, e.g. a side panel opened by a push left as on BMW's map), else
        // the nearest place that way; left with nothing there goes back (leaves the app)
        if (tilt && this.onTilt) {
            let r = null;
            try { r = this.onTilt(tilt, this.focusKey); } catch (e) { this.log.error('tilt', e); }
            if (r) { if (typeof r === 'string') this.pendingFocus = 'tgt:' + r; this._repaint(); return; }
        }
        if (tilt) {
            const to = this._toward(tilt, here);
            if (to) { this._focus(to); this._repaint(); } else if (tilt === 'W') this._back();
            return;
        }
        // one row of places for the knob: the header's tabs, the page's buttons and rows, the bar
        const ring = this._ring();
        let i = ring.findIndex((p) => p.k === this.focusKey);
        if (d && i >= 0 && ring[i].scroll && this._scrollBy(d * 70)) return;
        if (d && ring.length) {
            // the first turn lands on the page shown (or the first place there is)
            const sel = this._tabList().sel;
            i = i < 0 ? Math.max(0, ring.findIndex((p) => p.tab === sel)) : Math.max(0, Math.min(ring.length - 1, i + d));
            this._focus(ring[i]);
            this._repaint();
        }
        if (press && i >= 0) {
            const p = ring[i];
            if (p.tab != null) this._openTab(p.tab);
            else if (p.tgt) { try { Promise.resolve(p.tgt.run()).catch((e) => this.log.error('target', e)); } catch (e) { this.log.error('target', e); } this.pressed = p.k; this.pressedT = Date.now(); this._repaint(); }
            else if (p.bar) this._click(p.bar);
        }
    }
    /** A scrolling page (ctx.onScroll) moved by dy logical px; false when it was at its end already. */
    _scrollBy(dy) {
        let moved = false;
        try { moved = !!this.onScroll(dy); } catch (e) { this.log.error('scroll', e); }
        if (moved) this.tickHandlers.forEach((fn) => fn());
        return moved;
    }
    /** Where place p of the ring is on screen (the surface's px): { x, y, w, h }. */
    _rectOf(p) {
        const pl = this.place, k = pl.scale;
        if (p.tab != null) return ((this.chromeRec && this.chromeRec.tabRects) || []).find((q) => q.i === p.tab) || null;
        if (p.tgt) return { x: p.tgt.x * k + pl.ox, y: p.tgt.y * k + pl.oy, w: p.tgt.w * k, h: p.tgt.h * k };
        if (p.bar) { const b = this.buttons().find((q) => q.id === p.bar); return b ? { x: b.x - this.barOff - pl.x, y: pl.h - this.barH(), w: b.w, h: this.barH() } : null; }
        if (p.scroll) { const hx = HMI.left - pl.x; return { x: hx, y: this.headH(), w: pl.w - hx, h: pl.h - this.barH() - this.headH() }; }
        return null;
    }
    /**
     * The place nearest the controller's one in direction dir (N, S, E, W), by the places' centres: the
     * distance that way, the sideways one counting double. Nothing focused yet: the page's tab (left: none).
     */
    _toward(dir, here) {
        const ring = this._ring().filter((p) => !p.scroll || this.focusKey === 'scroll');
        const cur = ring.find((p) => p.k === this.focusKey), cr = cur && this._rectOf(cur);
        if (!cr) return dir === 'W' ? null : ring.find((p) => p.tab === here) || ring[0] || null;
        const cx = cr.x + cr.w / 2, cy = cr.y + cr.h / 2;
        let best = null, score = Infinity;
        ring.forEach((p) => {
            if (p === cur || p.scroll) return;
            const r = this._rectOf(p);
            if (!r) return;
            const dx = r.x + r.w / 2 - cx, dy = r.y + r.h / 2 - cy;
            const ahead = dir === 'E' ? dx : dir === 'W' ? -dx : dir === 'S' ? dy : -dy, side = dir === 'E' || dir === 'W' ? Math.abs(dy) : Math.abs(dx);
            if (ahead <= 4) return;
            const sc = ahead + 2 * side;
            if (sc < score) { score = sc; best = p; }
        });
        return best;
    }
    /** The controller is on place p of the ring (null: nowhere). */
    _focus(p) {
        this.focusKey = p ? p.k : null;
        this.focusTab = p && p.tab != null ? p.tab : null;
        this.focused = p && p.bar ? p.bar : null;
        if (this.focused) this._scroll();
    }

    /**
     * Touch (logical px): a tap (down and up on the same thing) on a tab opens its page; with the kit
     * running the screen also on a bar button (pressed), a sheet's targets, or the page (ctx.onTap).
     */
    _touch(phase, x, y) {
        if (phase === 1) this._activity();
        const inside = (r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
        // the app takes a whole gesture (ctx.onTouch: a dial or a slider under the finger): every move goes to it, and no
        // tap, scroll or target follows from it
        if (this.own() && this.onTouch && !this.sheet && (phase === 1 || this.touchTaken)) {
            if (phase === 1) {
                let took = false;
                try { took = !!this.onTouch(1, x, y); } catch (e) { this.log.error('touch', e); }
                this.touchTaken = took;
                if (took) { this.ownDown = null; this.downAt = null; return; }
            } else {
                try { this.onTouch(phase, x, y); } catch (e) { this.log.error('touch', e); }
                if (phase === 3) this.touchTaken = false;
                return;
            }
        }
        if (this.own()) {
            const pl = this.place, sx = x * pl.scale + pl.ox, sy = y * pl.scale + pl.oy;
            const bar = sy >= pl.h - this.barH() ? this.buttons().find((b) => sx >= b.x - this.barOff - pl.x && sx < b.x - this.barOff - pl.x + b.w) : null;
            // the header's tabs (Settings among them) work over a sheet too
            const tab = !bar && (this.tabs || []).find(inside);
            const tgt = !bar && !tab && !this.sheet ? (this.pageTargets || []).find(inside) : null;
            const key = bar ? 'bar:' + bar.id : tab ? 'tab:' + tab.i : tgt ? 'tgt:' + tgt.key : this.sheet ? 'sheet:' + (this.sheetTargets || []).findIndex(inside) : null;
            if (phase === 3 && this.dragging && !this.sheet) { this.dragging = false; this.ownDown = null; return; }
            if (phase === 3 && !this.dragging && key && key === this.ownDown && (tab || tgt)) {
                this.ownDown = null;
                if (tab) this._openTab(tab.i);
                else {
                    this.pressed = key; this.pressedT = Date.now(); this._repaint();
                    setTimeout(() => this._repaint(), 320);
                    try { Promise.resolve(tgt.run()).catch((e) => this.log.error('target', e)); } catch (e) { this.log.error('target', e); }
                }
                return;
            }
            // a finger moved on a sheet: its list follows (no tap then)
            if (phase === 1) { this.ownDown = key; this.downAt = { x, y }; this.lastY = y; this.dragging = false; } else if (phase === 2) {
                if (!this.sheet && this.pageScroll && this.onScroll && !bar && !tab && this.downAt) {
                    if (!this.dragging && Math.abs(y - this.downAt.y) > 14) this.dragging = true;
                    if (this.dragging) this._scrollBy(this.lastY - y);
                }
                if (this.sheet && this.sheet.scroll && !bar && this.downAt) {
                    if (!this.dragging && Math.abs(y - this.downAt.y) > 14) this.dragging = true;
                    if (this.dragging) { this.sheet.scroll(this.lastY - y); this._paintSheet(); }
                }
                this.lastY = y;
            } else if (phase === 3) {
                const was = this.ownDown;
                this.ownDown = null;
                if (this.dragging) { this.dragging = false; if (this.sheet && this.sheet.release) this.sheet.release(); return; }
                if (bar && was === key) { this._click(bar.id); return; }
                if (this.sheet) {
                    const i = (this.sheetTargets || []).findIndex(inside);
                    if (i >= 0 && was === key) this._sheetResult(() => this.sheetTargets[i].act());
                    return;
                }
                if (was && was.indexOf('bar:') === 0) return;
            }
            if (bar || this.sheet || tab || tgt) return;
        }
        const at = (this.tabs || []).find(inside);
        if (!at && this.onTap && this.own() && phase === 3 && this.downAt && Math.abs(x - this.downAt.x) < 30 && Math.abs(y - this.downAt.y) < 30) {
            Promise.resolve().then(() => this.onTap(x, y)).catch((e) => this.log.error('tap', e));
        }
        if (phase === 1) this.tabDown = at ? at.i : -1;
        else if (phase === 3) {
            const i = this.tabDown;
            this.tabDown = -1;
            if (at && at.i === i && this.onTab) Promise.resolve().then(() => this.onTab(i)).catch((e) => this.log.error('tab', e));
        }
    }

    /** The tabs of the frame just sent (rects in logical px, or in the surface's for the header). */
    _claimTabs(rects, r) {
        const pl = this.place;
        const logical = (q) => (r ? q : { i: q.i, x: (q.x - pl.ox) / pl.scale, y: (q.y - pl.oy) / pl.scale, w: q.w / pl.scale, h: q.h / pl.scale });
        this.tabs = (rects || []).map(logical);
        const W = pl.w, hx = HMI.left - pl.x, by = pl.h - this.barH();
        // the header as far as the HMI's status corner shows through it (iDrive 7); iDrive 8 has none in the
        // app's area: the whole row is the app's, as a tap there must not count as the HMI's (mgu-render closes)
        const he = HMI.status.h && !this.embedOn ? this.headEnd : W;
        if (this.own()) {
            // header (tabs), page and the slim bar: the back column and the status corner stay the HMI's
            const px = pl.left === 0 ? -pl.x : hx;     // (map style: the back arrow column's page part is the app's)
            this.gpu.claim([{ x: hx, y: 0, w: he - hx, h: this.headH() }, { x: px, y: this.headH(), w: W - px, h: pl.h - this.headH() }].filter((q) => q.h > 0 && q.w > 0).map(logical));
            return;
        }
        if (!this.onTab || this.tabs.length < 2) { this.gpu.claim([]); return; }
        this.gpu.claim(r ? [{ x: 0, y: 0, w: r.w, h: r.h }]
            : [{ x: hx, y: 0, w: he - hx, h: this.headH() }, { x: hx, y: this.headH(), w: W - hx, h: by - this.headH() }].map(logical));
    }

    /** GPU path gone (or off): the HMI's own image shows again - push a frame now. */
    _lost() {
        this.lastWords = null; this.bgShown = null;
        this.ui._invalidate && this.ui._invalidate();
        // the HMI's image still shows the plain background: draw the last frame there at once
        // (apps that draw only on changes would otherwise leave it blank)
        // Where the kit runs the screen and only an HMI popup (Option, a call) covers it, the HMI's image
        // stays plain: the renderer's picture comes back when the popup goes.
        const L = this.last;
        if (L && !this.active() && this.ui.isVisible(this.screen.name)) {
            const plain = this.ownable() && !this.blocked;
            const cv = new Canvas(L.w, L.h);
            if (plain) cv.clear(this.theme().bg); else play(L.frame.words(), cv);
            Promise.resolve(L.softImage(L.name, cv)).catch(() => {});
        }
        this._hmiBar();
        this.tickHandlers.forEach((fn) => fn());
        this.layoutKey = null;
        this._layoutChanged();
    }

    /** The HMI's own bar buttons: hidden where the kit runs the screen (its bar, tabs and page buttons
     *  take their place), so none shows around an HMI popup; shown for every other path. */
    _hmiBar() {
        const hide = (this.ownable() && !this.blocked) || (this._barAuto() && this.barIdle);
        if (this.hmiBarHidden === hide) return;
        this.hmiBarHidden = hide;
        (this.screen.buttons || []).forEach((b) => { if (this.ui.visible) this.ui.visible(b[0], !hide); });
    }

    /**
     * The HMI's bar hidden while idle (setting "barHide": "auto"), as BMW's map hides its controls: in the standard
     * layout on a renderer with touch (it claims the page, so a touch on it reaches the app and shows the bar again).
     * Not with the software path (no touch: the bar could not come back).
     */
    _barAuto() {
        const g = this.gpu;
        return this.settings.get('barHide') === 'auto' && !!(g && g.ready && g.touch && !this.blocked) && !this.ownable();
    }
    /** A touch, a bar press, the screen shown again: the bar back (if hidden), hidden again BAR_IDLE_MS later. */
    _activity() {
        this.barT = Date.now();
        if (this.barIdle) { this.barIdle = false; this._hmiBar(); }
    }
    _barTick() {
        if (!this.barIdle && this._barAuto() && Date.now() - (this.barT || 0) >= BAR_IDLE_MS) { this.barIdle = true; this._hmiBar(); }
        else if (this.barIdle && !this._barAuto()) { this.barIdle = false; this._hmiBar(); }
    }

    layout() {
        const v = this.settings.get('layout') || 'full';
        return LAYOUTS.indexOf(v) >= 0 ? v : 'full';
    }

    /** The app's area on a screen with one (iDrive 8): the renderer's (X_READY), when it is a sane one, else h.area. */
    _area(h) {
        const a = this.gpu && this.gpu.area;
        return a && a.w >= 1000 && a.h >= 400 && a.x >= 0 && a.y >= 0 && a.x + a.w <= h.screen.w && a.y + a.h <= h.screen.h ? a : h.area;
    }

    /** Renderer placement for the current layout. */
    _place() {
        if (!this.gpu || !this.gpu.ready) return;
        const scr = this.gpu.screen, v = this.layout();
        HMI = geometryFor(scr);
        let pl;
        // iDrive 8 has only the full layout (no HMI page box of iDrive 7's size to sit in)
        // in-page: the renderer's box, the full layout (or map style) in it; the template has no bar of the HMI's
        const top = this.embedOn ? this._embedTop() : 0, eb = this.embedOn ? this._embedBox() : null;
        if (!this.embedOn && ((v === 'standard' && HMI === HMI7) || scr.w !== HMI.screen.w || scr.h !== HMI.screen.h)) {
            pl = { x: HMI7.img.x, y: HMI7.img.y, w: HMI7.img.w, h: HMI7.img.h, scale: 1, ox: 0, oy: 0, full: false };
        } else {
            // iDrive 7: the surface covers the whole screen, so the HMI's own bar can't show under the back
            // arrow column; the page content goes right of that column. iDrive 8: the area under its status bar
            const a = eb ? { x: eb[0], y: eb[1] + top, w: eb[2], h: eb[3] - top } : HMI.area ? this._area(HMI) : { x: 0, y: 0, w: scr.w, h: scr.h };
            // map style (2.5.2): the page over the back arrow column too (only the home button above it stays the
            // HMI's), so its left margin is the right one's - BMW's map covers the column the same way
            // (in-page the HMI draws its back arrow over that column, on top of the app: it stays a margin of its own there,
            // as on BMW's pages and the Store's, so the arrow lies beside the cards, not on them)
            const left = v === 'map' && !this.embedOn ? 0 : Math.max(0, HMI.left - a.x);
            const w = a.w - left, h = a.h, src = FULL.src;
            const ah = h - this.headH() - this.barH();
            const s = Math.floor(Math.min(w / src.w, ah / src.h) * 1000) / 1000;
            pl = {
                x: a.x, y: a.y, w: a.w, h, full: true, embedTop: top,
                scale: s,
                ox: left + Math.round((w - src.w * s) / 2 - src.x * s), left,
                oy: Math.round(this.headH() + (ah - src.h * s) / 2 - src.y * s),
            };
            // no bar under the page (the kit's, emptied): a page that reaches down (its panels, a sheet: it reads
            // extra, logical px below the app's 520, G.panel) starts where it does over the slim bar, and its
            // panels go on down to the screen's bottom; any other stays centred (_reach picks one for each frame)
            const spare = ah - 2 * PAGE_GAP - src.h * s;
            if (!this.barH() && spare > 0) {
                const top = Math.round(this.headH() + PAGE_GAP - src.y * s);
                if (this.screen && this.screen.chrome === false) {
                    // a screen the app draws whole (a game, in screen pixels): its page right at the top
                    pl.oy = top;
                    pl.extra = Math.floor(spare / s);
                } else {
                    pl.oyMid = pl.oy;
                    pl.oyTop = Math.max(top, Math.round(this.headH() + (ah - FULL.barH - src.h * s) / 2 - src.y * s));
                    pl.extra = Math.floor((h - PAGE_GAP - pl.oyTop) / s - PAGE.h);
                    if (this.reaches) pl.oy = pl.oyTop;     // as the last frame was (it may draw in screen pixels, r.place)
                }
            }
        }
        this.place = pl;
        this.gpu.place(this._dev(pl));
        this._grab();
        this._hmiBar();
        this.recorders.clear();             // text sizes depend on the scale
        this.app = null; this.outRec = null;
        this.lastWords = null;              // a new placement (or its dropped resources) needs a frame, the same or not
        this.log.info('display: renderer placement ' + JSON.stringify(pl) + ' (layout ' + v + (this.embedOn ? ', in-page' : '') + ')');
        // (only a real change: hideButton places again for every button it hides)
        const key = JSON.stringify([pl, this.own(), this.screen ? this.buttons().map((b) => b.id) : []]);
        if (key !== this.layoutKey) { this.layoutKey = key; this._layoutChanged(); }
    }
    /** Apps that draw only on changes draw again: the last frame has the old layout (bar, header, place). */
    _layoutChanged() { this.layoutHandlers.forEach((fn) => { try { fn(); } catch (e) { this.log.error('layout', e); } }); }

    /** No bar under the page: one that reaches down (it read the recorder's extra) starts as over the slim bar, any other is centred. */
    _reach(reaches) {
        const pl = this.place;
        if (!pl || pl.oyTop == null) return;
        const oy = reaches ? pl.oyTop : pl.oyMid;
        if (pl.oy === oy) return;
        pl.oy = oy;
        this.gpu.place(this._dev(pl));      // (the same scale: the renderer keeps our resources)
        this.lastWords = null;              // the renderer draws the page at the new oy with the next frame
    }

    /** the screen is up and not covered by an HMI popup */
    _shown() {
        // the HMI's settings screen over ours (no drawn settings: another renderer, software): it shows, not our picture
        // (in-page: an HMI popup is drawn over the app by the HMI itself, so the app stays)
        return this.ui.isVisible(this.screen.name) && !this.ui.isVisible('SETTINGS') && (this.embedOn || !this.ui.hasFocus || this.ui.hasFocus(this.screen.name));
    }

    _syncVisible() {
        if (!this.gpu) return;
        const on = this._shown();
        if (!on && this.showTimer) { clearTimeout(this.showTimer); this.showTimer = null; }
        if (on && !this.gpu.visible) {
            // the HMI zooms / slides its page in when the screen opens: the picture shows once the page
            // stands where it ends, not shifted and too big for a moment on top of the animation
            if (!this.showTimer) {
                this.showTimer = setTimeout(() => {
                    this.showTimer = null;
                    if (!this.gpu || this.gpu.visible || !this._shown()) return;
                    this.shownT = Date.now(); this.softDone = false;
                    this.gpu.show(true);
                    this.lastWords = null;
                }, SHOW_DELAY_MS);
            }
            return;
        }
        this.gpu.show(on);
        if (on) this.lastWords = null;
    }

    /** GPU path usable for this screen right now? */
    active(stateName) {
        return !!(this.gpu && this.gpu.ready && this.place && !this.blocked && (!stateName || stateName === this.screen.name) && this._shown());
    }

    /** The surface to draw a frame on (reused). */
    canvas(w, h) {
        const scale = this.active() ? this.place.scale : 1;
        const key = w + 'x' + h + '@' + scale;
        let r = this.recorders.get(key);
        if (!r) { r = new Recorder(w, h, { textScale: scale }); this.recorders.set(key, r); }
        r.reset();
        r.tabRects = null;
        // full-screen layout: G.frame hands its tabs to the header instead of drawing them
        r.chrome = this.active() && this.place.full && this.screen.chrome !== false ? { tabs: null } : null;
        // where the frame lands on screen (apps that draw some parts in screen pixels, r.xf)
        r.place = this.active() ? this.place : null;
        // the kit runs the screen: buttons drawn on the page (G.button) take the place of the bar's
        r.own = this.own() && this.active();
        r.extra = r.own && this.place.extra ? this.place.extra : 0;
        return r;
    }

    /**
     * Show a frame. r: Recorder (or a canvas.js Canvas / PNG buffer from old code).
     * Returns a promise like ui.image.
     */
    present(name, r, softImage) {
        if (!(r instanceof Recorder)) return softImage(name, r);
        if (r.chrome && r.chrome.tabs) this.tabInfo = r.chrome.tabs;
        else if (r.tabInfo) this.tabInfo = r.tabInfo;
        this._embedTitle();
        if (!this.sheet) {
            this.pageTargets = r.targets || []; this.pageScroll = r.scroll && typeof r.scroll === 'object' ? r.scroll : !!r.scroll;
            // the knob onto the button ctx.onTilt named, once it is on the page
            const pf = this.pendingFocus && this.pageTargets.find((q) => 'tgt:' + q.key === this.pendingFocus);
            if (pf) { this._focus({ k: this.pendingFocus, tgt: pf }); this.pendingFocus = null; }
        }
        // a sheet is over the page: the app's frames wait (the last one comes back when it closes)
        if (this.sheet && this.active() && this.place.full) {
            if (r.chrome) this.saved = Object.assign({}, this.saved || {}, {
                name, softImage, w: r.w, h: r.h, textScale: r.textScale, words: new Uint32Array(r.words()),
                atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []), tabs: r.chrome.tabs,
                reaches: r.extraUsed,
            });
            return Promise.resolve();
        }
        // Standard/software layout: keep the rightmost 96 px free for the DEMO badge.
        // Full-screen GPU layout draws it below the native status strip in _drawChrome.
        if (!(r.chrome && this.active() && this.place.full) && !r._cnStamped) {
            r.xf().noclip();
            drawCredit(r, r.w - 96, 25);
            r._cnStamped = true;
        }
        // the app's page reaches down or not (never a sheet's frame): _place starts from it
        this.reaches = !!r.extraUsed;
        if (this.active()) {
            let out = r;
            if (this.place.full && r.chrome) {
                // keep the app's own part: the display redraws the header and bar over it by itself
                this.app = {
                    name, softImage, w: r.w, h: r.h, textScale: r.textScale, words: copyInto(this.appStore, r.words()),
                    atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []), tabs: r.chrome.tabs,
                    reaches: r.extraUsed,
                };
                out = this._compose();
            } else { this.app = null; this._reach(r.extraUsed); }
            this._send(name, out, softImage, false);
            if (this.place.full && r.chrome) this._claimTabs(this.chromeRec.tabRects, null);
            else if (this.own()) this._claimTabs(null, null);
            else this._claimTabs(r.tabRects, r);
            // the HMI's own image under the renderer's surface: a plain background, once
            const t = this.theme();
            if (this.bgShown !== t.bg) {
                this.bgShown = t.bg;
                return softImage(name, new Canvas(r.w, r.h).clear(t.bg));
            }
            return Promise.resolve();
        }
        this.app = null;
        this._keep(name, r, softImage);
        // an HMI popup covers the screen the kit runs: the HMI's image stays plain (_lost) meanwhile
        if (this.ownable() && !this.blocked && this.gpu.visible === false && this.ui.isVisible(this.screen.name)) return Promise.resolve();
        const cv = new Canvas(r.w, r.h);
        play(r.words(), cv);
        return softImage(name, cv);
    }

    /** Send a frame to the renderer (skipped when identical to the last one, within a second). */
    _send(name, out, softImage, force) {
        const w = out.words();
        // unchanged frame (parked car, steady values): nothing to send - but at least one a
        // second, the renderer hides an app that goes quiet for 3 s (hung app over the HMI)
        const now = Date.now();
        const same = !!this.lastWords && this.lastWords.length === w.byteLength && Buffer.from(w.buffer, w.byteOffset, w.byteLength).equals(this.lastWords);
        // frames in a row the same as the one before (the loop draws a still page slower: mgu.js loop, STILL_FRAMES)
        this.stillFrames = same && !force ? (this.stillFrames || 0) + 1 : 0;
        if (!force && same && now - this.lastSent < 1000) return;
        this.lastSent = now;
        this.gpu.frame(out);
        const lw = copyInto(this.lastStore, w);
        this.lastWords = Buffer.from(lw.buffer, lw.byteOffset, lw.byteLength);
        this._keep(name, out, softImage);
        this._stats();
    }

    /** The app's last frame with the current header and bar. */
    _compose() {
        const a = this.app;
        const o = this.outRec && this.outRec.w === a.w && this.outRec.h === a.h ? this.outRec : (this.outRec = new Recorder(a.w, a.h, { textScale: a.textScale }));
        o.reset();
        o._grow(a.words.length); o.u.set(a.words, 0); o.n = a.words.length;
        a.atlases.forEach((x) => o.atlases.add(x)); a.ramps.forEach((x) => o.ramps.add(x));
        if (a.images) a.images.forEach((x) => o.images.add(x));
        if (a.layersUsed.size) { o.layersUsed = o.layersUsed || new Set(); a.layersUsed.forEach((x) => o.layersUsed.add(x)); }
        o.chrome = { tabs: a.tabs };
        this._reach(a.reaches);             // (before _drawChrome: its focus marks follow the page)
        this._drawChrome(o);
        return o;
    }

    /** Header / bar changed (focus, press): show it now, without waiting for the app's next frame. */
    _repaint() {
        this.lastWords = null;
        if (!this.app || !this.active() || !this.place.full) return;
        const oy = this.place.oy;
        try { this._send(this.app.name, this._compose(), this.app.softImage, true); } catch (e) { this.log.warn('display: repaint ' + e); }
        // the page moved (a sheet closed over a centred page): its claims and tabs follow it
        if (this.place.oy !== oy && this.chromeRec) this._claimTabs(this.chromeRec.tabRects, null);
    }

    /** Remember the last frame: resent as keepalive, or drawn in software when the GPU goes. */
    _keep(name, r, softImage) {
        const words = copyInto(this.keepStore, r.words());
        this.last = {
            name, softImage, w: r.w, h: r.h,
            frame: { words: () => words, atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []) },
        };
        if (!this.keepTimer) {
            this.keepTimer = setInterval(() => {
                // apps that draw only on changes still send a frame every second (renderer watchdog)
                if (this.last && this.active() && Date.now() - this.lastSent >= 1000) { this.lastSent = Date.now(); this.gpu.frame(this.last.frame); }
                this._softIfNoTick();
            }, 500);
            if (this.keepTimer.unref) this.keepTimer.unref();
        }
    }

    /**
     * Shown for 2 s and the renderer has not taken a frame (no tick): it may not be on screen yet (the
     * first app opened after the head unit started showed only the HMI's empty page). The last frame
     * goes into the HMI's own image too, once; the renderer's surface covers it when it comes.
     */
    _softIfNoTick() {
        const L = this.last;
        if (!L || this.softDone || !this.active() || !this.shownT || Date.now() - this.shownT < 2000 || (this.tickT || 0) > this.shownT) return;
        this.softDone = true;
        this.log.info('display: no frame taken by the renderer 2 s after showing - the last frame drawn in the HMI too');
        const cv = new Canvas(L.w, L.h);
        play(L.frame.words(), cv);
        Promise.resolve(L.softImage(L.name, cv)).catch(() => {});
    }

    _stats() {
        this.frames++;
        const now = Date.now();
        if (now - this.statT >= 10000) {
            const g = this.gpuStats;
            this.log.info('display: ' + Math.round(this.frames * 1000 / (now - this.statT)) + ' fps sent' +
                (g ? ', renderer ' + g.fps + ' fps, ' + (g.avgUs / 1000).toFixed(2) + ' ms per frame (max ' + (g.maxUs / 1000).toFixed(1) + ')' : ''));
            this.frames = 0; this.statT = now;
        }
    }

    /**
     * Full-screen layout: header, slim bar and the see-through status corner, appended to the
     * frame in the surface's own pixels (xf). Software playback skips this part.
     */
    _drawChrome(r) {
        const pl = this.place, t = this.theme(), W = pl.w, H = pl.h;
        const c = this.chromeRec || (this.chromeRec = new Recorder(W, H));
        c.reset();
        const tb = this.own() ? this._tabList() : r.chrome.tabs || { tabs: [], sel: -1, badges: [] };
        // compact header in the HMI strip's own black, only as wide as its name, tabs and badges:
        // right of it the HMI's strip shows through (radio station, phone signal, status icons)
        const hx = HMI.left - pl.x;
        // map style (2.6.4 on a G26: the page's name over the HMI's own top bar): no header of the kit's at all - the
        // HMI's top bar shows, as over BMW's map; the app's pages are in its side bars there
        const map = this.mapStyle();
        let sx = hx, mapEnd = hx;
        if (!map) {
            const end = G.header(c, Object.assign({}, t, { bg: HMI.headBg }), hx, 0, HMI.status.x - pl.x - hx, FULL.headH,
                this.embedOn ? '' : this.screen.title || this.spec.title, tb.tabs, tb.sel, tb.badges, true, true);
            // the HMI's own title is in the strip under the header: a narrower header (a sheet: no tabs) stays
            // as wide as the app's widest, so none of that title shows beside it
            if (!this.sheet) this.headMax = Math.max(this.headMax || 0, end);
            sx = Math.min(HMI.status.x - pl.x, Math.ceil(Math.max(end, this.headMax || 0)));
            if (sx > end) { c.fillRect(end, 0, sx - end, FULL.headH - 2, HMI.headBg); c.fillRect(end, FULL.headH - 2, sx - end, 2, G.withAlpha('#ffffff', 0.22)); }
        } else if (tb.tabs.length > 1 && !this._embedMap()) {
            // map style: the tabs alone, on the page's own background (the strip is the page's there), no line under them
            mapEnd = Math.ceil(G.header(c, t, hx, 0, HMI.status.x - pl.x - hx, FULL.headH, '', tb.tabs, tb.sel, tb.badges, true, true));
            c.fillRect(hx, FULL.headH - 2, mapEnd - hx, 2, t.bg);
        } else c.tabRects = [];
        this.headEnd = sx;
        // the tab the controller is on (the kit holds it: Display._ccu)
        const ft = this.focusTab != null && (!this.sheet || this.sheetHead) && (c.tabRects || []).find((q) => q.i === this.focusTab);
        if (ft) c.strokeRoundRect(ft.x + 4, ft.y + 10, ft.w - 8, ft.h - 20, 10, 2, t.sel || t.accent);
        // the page button (or row) the controller is on, and one just pressed
        const k = pl.scale, onPage = (key) => !this.sheet && key && (this.pageTargets || []).find((q) => 'tgt:' + q.key === key);
        const pt = onPage(this.focusKey), pp = Date.now() - this.pressedT < 300 && onPage(this.pressed);
        if (pp && pp.r !== 'hint') c.roundRect(pp.x * k + pl.ox, pp.y * k + pl.oy, pp.w * k, pp.h * k, (pp.r != null ? pp.r : pp.h / 2) * k, G.withAlpha(t.sel || t.accent, 0.35));
        // the controller on a page that scrolls: a frame round the page; on a list (cv.scroll = { y, bar }) its
        // scroll bar in the colour of the selection (bar: where the page drew it, so it moves with the list)
        const sb = this.focusKey === 'scroll' && !this.sheet && this.pageScroll;
        if (sb === true) c.strokeRoundRect(hx + 6, FULL.headH + 6, W - hx - 12, H - this.barH() - FULL.headH - 12, 14, 3, G.withAlpha(t.sel || t.accent, 0.8));
        else if (sb && sb.bar) c.roundRect((sb.bar.x - 2) * k + pl.ox, sb.bar.y * k + pl.oy, (sb.bar.w + 4) * k, sb.bar.h * k, (sb.bar.w / 2 + 2) * k, t.sel || t.accent);
        if (pt && pt.r === 'hint') {
            // a place that shows nothing (an edge that opens a side bar, map style): no ring round it - a slim chevron at
            // the edge, pointing in, as BMW's map shows where its menu comes from
            const left = pt.x * k + pl.ox < W / 2, cx = left ? Math.max(6, pt.x * k + pl.ox + 10) : Math.min(W - 6, (pt.x + pt.w) * k + pl.ox - 10);
            const cy = (pt.y + pt.h / 2) * k + pl.oy, d = left ? 1 : -1;
            c.polyline([[cx, cy - 16], [cx + d * 10, cy], [cx, cy + 16]], 3, t.sel || t.accent);
        } else if (pt) c.strokeRoundRect(pt.x * k + pl.ox - 5, pt.y * k + pl.oy - 5, pt.w * k + 10, pt.h * k + 10, (pt.r != null ? pt.r : pt.h / 2) * k + 5, 3, t.sel || t.accent);
        // the strip's bottom edge continues under the see-through part (map style: all of the strip is the HMI's)
        if (!map) {
            c.fillRect(sx, 0, W - sx, FULL.headH, HMI.headBg);
            c.fillRect(sx, FULL.headH - 2, W - sx, 2, G.withAlpha('#ffffff', 0.22));
        }
        // slim bar: each label over its HMI button
        const by = H - this.barH();
        const btns = this.buttons().map((b) => ({ id: b.id, label: b.label, x: b.x - this.barOff - pl.x, w: b.w }));
        const flash = this.pressed && Date.now() - this.pressedT < 300 ? btns.findIndex((b) => b.id === this.pressed) : -1;
        const focus = btns.findIndex((b) => b.id === this.focused);
        if (btns.length && this.barH()) G.menuBar(c, t, 0, by, W, FULL.barH, btns, focus, 'slim', flash);
        // the HMI's status icons and its back arrow column (home button, back arrow) show through;
        // the column under them is covered, so the HMI's own bar doesn't show at the bottom left, nor the
        // mark the HMI draws above it when its bar is wider than the screen (eDrive's "Reset drive totals")
        if (this.embedOn) {
            // in-page: BMW's strip is over the box, not in it - the header row is the app's whole width, the back arrow
            // column the page's background (the HMI draws its back arrow over it)
            // (map style: the tabs' row on the page's background - none at all without tabs, _embedMap: the page is there)
            if (map) { if (this.headH()) c.fillRect(mapEnd, 0, W - mapEnd, FULL.headH, t.bg); } else c.fillRect(sx, 0, W - sx, FULL.headH, HMI.headBg);
            if (hx > 0 && pl.left !== 0) c.fillRect(0, 0, hx, H, t.bg);
        } else if (map) {
            // map style, full screen as BMW's map (2.6.9): the HMI's title strip covered by the page's own background,
            // only its home button (left) and its status box (right) show, over the page
            const stx = HMI.status.x - pl.x;
            c.fillRect(mapEnd, 0, stx - mapEnd, FULL.headH, t.bg);
            c.fillRect(stx, HMI.status.h, W - stx, FULL.headH - HMI.status.h, t.bg);
            c.clip(stx, 0, W - stx, HMI.status.h).clear(0).noclip();
        } else c.clip(sx, 0, W - sx, HMI.status.h).clear(0).noclip();
        if (hx > 0 && !this.embedOn) c.clip(0, 0, hx, (pl.left === 0 ? FULL.headH : HMI.colEnd) - pl.y).clear(0).noclip();
        drawCredit(c, W - 18, FULL.headH + 17);
        // (in-page: these surface pixels start under BMW's strip, pl.embedTop lower on the renderer's surface)
        r.xf(1, 0, pl.embedTop || 0).append(c).xf();
    }

    /** A bar button's text changed (ui.text): its width, and so the bar's layout, follow. */
    label(id, text) {
        if (!(this.screen && (this.screen.buttons || []).some((b) => b[0] === id))) return;
        if (this.labels[id] === String(text)) return;
        this.labels[id] = String(text);
        this._btns = null;
        this._scroll();
        this._repaint();
    }

    /**
     * Wider than the screen, the HMI scrolls its bar as little as needed to show the focused
     * button whole between x 132 and the screen's right edge (measured), and keeps that offset
     * until focus leaves the visible part again. The slim bar copies it, so each label stays over
     * the HMI button a tap lands on.
     */
    _scroll() {
        const f = this.buttons().find((b) => b.id === this.focused);
        if (!f) return;
        const right = HMI.screen.w;
        if (f.x + f.w - this.barOff > right) this.barOff = f.x + f.w - right;
        if (f.x - this.barOff < HMI.btn.x) this.barOff = f.x - HMI.btn.x;
        if (this.barOff < 0) this.barOff = 0;
    }

    /**
     * Height of the kit's slim bar: 0 for a screen with "bar": false in app.json (a game: its
     * bar buttons still exist in the HMI under the surface, for focus and taps, but aren't drawn).
     */
    barH() {
        if (this.screen && (this.screen.bar === false || this.screen.chrome === false)) return 0;
        // the kit's bar with nothing left on it (its buttons on the page, Settings a tab): no bar
        return this.ownable() && !this.buttons().length ? 0 : FULL.barH;
    }
    /** Leave bar button id out where the kit runs the screen (the app draws it on the page there). */
    hideButton(id) {
        this.ownHidden.add(id); this._btns = null;
        if (this.place) this._place();
    }
    /** Header height: 0 for "chrome": false (the app draws the whole screen itself, e.g. a game). */
    headH() { return (this.screen && this.screen.chrome === false) || this._embedMap() ? 0 : FULL.headH; }
    /** In-page map style: no tab row of the kit's at all (BMW's strip is over the page, the page's name in its title,
     *  as on BMW's map): the pages are the side bar's and the controller's. */
    _embedMap() { return !!this.embedOn && this.layout() === 'map'; }

    /**
     * The HMI's bar buttons in screen pixels, unscrolled: [{ id, label, x, w }]. Where the kit runs
     * the screen, the bar is its own: the page buttons are left out (the tabs, touched or pushed to
     * with the controller, turn the pages); they stay in the HMI's bar for the other paths.
     */
    buttons() {
        const own = this.ownable();
        if (this._btns && this._btnsOwn === own) return this._btns;
        this._btnsOwn = own;
        const m = new Recorder(1, 1);
        let x = HMI.btn.x;
        this._btns = (this.screen.buttons || []).filter((b) => !own || (PAGER.indexOf(b[0]) < 0 && b[0] !== 'BTN_SETTINGS' && !this.ownHidden.has(b[0]))).map((b) => {
            const label = this.labels[b[0]] != null ? this.labels[b[0]] : String(b[1] || b[0]);
            const w = Math.round(m.textWidth(label, HMI.btn.size, { font: 'label' }) * HMI.btn.k) + HMI.btn.pad;
            const r = { id: b[0], label, x, w };
            x += w;
            return r;
        });
        return this._btns;
    }

    onTick(fn) { this.tickHandlers.push(fn); }
    onLayout(fn) { this.layoutHandlers.push(fn); }
}

module.exports = { Display, HMI: HMI7, HMI7, HMI8, FULL };
