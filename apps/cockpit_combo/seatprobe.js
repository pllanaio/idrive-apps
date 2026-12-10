'use strict';
/**
 * seatprobe.js - does the car let Combo listen to BMW's own seat interfaces? Reading only: nothing is sent to them.
 *
 * From the head unit's interface catalog (reference/someip-interfaces.json):
 *   de.bmw.infotainment.misc.SeatFunction (instance 1), what BMW's seat menu talks to:
 *     statusSeatAdjustment            the seat's memory: recall of M1-M3 (AUFRUF_M1 ...), storing, cancelled; the axes moving
 *     statusSeatAdjustmentDR / PS     the driver's / passenger's own switches, the memory buttons 1, 2, 3 and M among them
 *     statusConfigSMFAMode            the car's own settings: entry / exit assistance (easy entry), seat and mirrors after
 *                                     unlocking or opening the door, the memory display
 *     operationSeatMenuDR / PS        the seat menu button
 *     statusRequestMMIDisplay         request to show the seat settings display (touch may trigger it)
 *     statusRemoteControlSeatAdjustmentDRPS
 *     (its controlSeatAdjustment - MEMORY_1 .. MEMORY_3, the seat module's own recall - is not used: a later version, once
 *     a car's log shows the interface answers)
 *   com.harman...SeatCommandProxyCtrl (instance Inst1): seatProxySeatOperationStatus, the head unit's own seat-motor
 *     proxy (start / alive / stop operation; only its status read here)
 *   ComfortFunction2.statusRequestMMIDisplay and ComfortFunctionIuK's two front-seat adjustment/additional-function
 *     fields, where offered: alternate sources for the menu hint and seat interaction. The ambient watcher has its
 *     own independent read-only subscription to ComfortFunctionIuK.
 *
 * Each value is logged when it changes (the same value not again), at most LOG_MAX lines; how each interface came up once.
 *
 *   const p = probe(ctx.signals, log)
 *   p.summary()     'SeatFunction available, 3 values; seat proxy not offered' (for the Seats tab's log line)
 */
const SEAT_FUNCTION = 'de.bmw.infotainment.misc.SeatFunction';
const PROXY = 'com.harman.infotainment.systeminfrastructure.seatcommandproxy.seatcommandproxy.SeatCommandProxyCtrl';
const COMFORT2 = 'de.bmw.infotainment.misc.ComfortFunction2';
const COMFORT_IUK = 'de.bmw.infotainment.misc.ComfortFunctionIuK';
const { safeShape } = require('./seat_capture');
const FIELDS = ['statusSeatAdjustment', 'statusSeatAdjustmentDR', 'statusSeatAdjustmentPS', 'statusConfigSMFAMode',
    'operationSeatMenuDR', 'operationSeatMenuPS', 'statusRequestMMIDisplay', 'statusRemoteControlSeatAdjustmentDRPS'];
const COMFORT_IUK_FIELDS = ['statusSeatAdditionalFunctionSeatDR', 'statusSeatAdditionalFunctionSeatPS', 'statusSeatAdjustmentDR', 'statusSeatAdjustmentPS'];
const LOG_MAX = 80;

function probe(signals, log, observe) {
    const last = {}, state = { fn: null, proxy: null, comfort2: null, comfortIuk: null, values: 0 };
    let lines = 0;
    const seen = (name, source) => (v) => {
        let s;
        try { s = JSON.stringify(v); } catch (e) { s = String(v); }
        const key = (source || 'SeatFunction') + '.' + name;
        if (last[key] === s) return;
        last[key] = s;
        state.values++;
        if (typeof observe === 'function') observe(name, v, source || 'SeatFunction');
        if (lines < LOG_MAX) { lines++; log.info('seat functions: ' + (source && source !== 'SeatFunction' ? source + '.' : '') + name + ' ' + safeShape(v, 0).slice(0, 120)); }
    };
    const handlers = {};
    FIELDS.forEach((f) => { handlers[f] = seen(f); });
    const up = (what, key) => (res) => {
        state[key] = res;
        log.info('seat functions: ' + what + (res.error ? ' not set up: ' + res.error : ' set up, offered by the car: ' + res.available));
    };
    Promise.resolve().then(() => signals.watch(SEAT_FUNCTION, '1', handlers, log)).then(up('SeatFunction', 'fn'))
        .catch((e) => log.warn('seat functions: SeatFunction: ' + (e && e.message || e)));
    Promise.resolve().then(() => signals.watch(PROXY, 'Inst1', { seatProxySeatOperationStatus: seen('seatProxySeatOperationStatus', 'SeatProxy') }, log)).then(up('seat proxy', 'proxy'))
        .catch((e) => log.warn('seat functions: seat proxy: ' + (e && e.message || e)));
    Promise.resolve().then(() => signals.watch(COMFORT2, '1', { statusRequestMMIDisplay: seen('statusRequestMMIDisplay', 'ComfortFunction2') }, log)).then(up('ComfortFunction2', 'comfort2'))
        .catch((e) => log.warn('seat functions: ComfortFunction2: ' + (e && e.message || e)));
    const comfortHandlers = {};
    COMFORT_IUK_FIELDS.forEach((f) => { comfortHandlers[f] = seen(f, 'ComfortFunctionIuK'); });
    Promise.resolve().then(() => signals.watch(COMFORT_IUK, '1', comfortHandlers, log)).then(up('ComfortFunctionIuK', 'comfortIuk'))
        .catch((e) => log.warn('seat functions: ComfortFunctionIuK: ' + (e && e.message || e)));
    const one = (res, name) => (!res ? name + ' asking' : res.error ? name + ' not set up' : name + (res.available ? ' available' : ' not offered'));
    return {
        state,
        summary: () => one(state.fn, 'SeatFunction') + ', ' + state.values + ' values; ' + one(state.proxy, 'seat proxy')
            + '; ' + one(state.comfort2, 'ComfortFunction2') + '; ' + one(state.comfortIuk, 'ComfortFunctionIuK'),
    };
}

module.exports = { probe, SEAT_FUNCTION, PROXY, COMFORT2, COMFORT_IUK, FIELDS, COMFORT_IUK_FIELDS };
