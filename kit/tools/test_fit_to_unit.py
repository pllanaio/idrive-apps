#!/usr/bin/env python3
"""build.py fit_to_unit: what a unit's interface catalog lacks is taken out of an app's SOME/IP manifest, so BMW's
installer accepts the app (issue #145). A missing field, method, broadcast or instance of any interface goes, and a
field's r / s / w without its getter / notifier / setter; a missing interface only when app.json marks it "_optional";
an interface left with nothing goes; the platform's own proxies stay; no catalog, nothing changes.
    python3 kit/tools/test_fit_to_unit.py
"""
import json, os, sys, tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build  # noqa: E402

checks = fails = 0


def ok(cond, msg):
    global checks, fails
    checks += 1
    if not cond:
        fails += 1
        print('FAIL ' + msg)


spec = {'id': 't', 'signals': {
    'de.bmw.infotainment.vehicle.CDS': {'statusEngineSpeed2': 'rs', 'statusBattery2': 'rs', 'readOnly': 'rs', 'noRead': 'r', 'setIt': 'rw'},
    'de.bmw.infotainment.vehicle.TPMS': {'_optional': 'tyres', '_instances': ['1', 'Gone'], 'pressure': 'rs'},
    'de.bmw.infotainment.a4a.carplay.CarPlayManager': {'_optional': 'CarPlay guiding', '_instances': 'CarPlayManagerInst1', 'state': 'rs'},
    'de.bmw.infotainment.drivingexcitement.Efficiencytainment2': {'_optional': 'the power meter', 'displayPowerDrive2': 'rs'},
    'de.bmw.infotainment.navigation.guiding.GuidanceEventList': {'_optional': 'the phone\'s turns', '_instances': 'Main_Instance',
                                                                 '_methods': ['queryContent', 'gone'], '_broadcasts': ['changed']},
    'de.bmw.infrastructure.analytics.BasicDataSet': {'_optional': 'gearbox oil temperature', 'x': 'rs'},
    'de.bmw.infotainment.checkcontrol.CheckControlMaster': {'messages': 'rs'},
}}
catalog = {'interfaces': {
    # fields as BMW's catalog has them (a map by name); methods and events too
    'de.bmw.infotainment.vehicle.CDS': {'fields': {'statusEngineSpeed2': {'getter': {}, 'notifier': {}}, 'readOnly': {'getter': {}},
                                                   'noRead': {'notifier': {}}, 'setIt': {'getter': {}}}, 'methods': {}, 'events': {}},
    'de.bmw.infotainment.drivingexcitement.Efficiencytainment2': {'fields': {'other': {'getter': {}}}},
    'de.bmw.infotainment.navigation.guiding.GuidanceEventList': {'fields': {}, 'methods': {'queryContent': {}}, 'events': {'changed': {}}},
    'de.bmw.infotainment.vehicle.TPMS': {'fields': {'pressure': {'getter': {}, 'notifier': {}}}},
    'de.bmw.infotainment.a4a.carplay.CarPlayManager': {'fields': {'state': {'getter': {}, 'notifier': {}}}},
}, 'instanceIDs': {
    'de.bmw.infotainment.vehicle.CDS': {'1': 1}, 'de.bmw.infotainment.drivingexcitement.Efficiencytainment2': {'1': 1},
    'de.bmw.infotainment.navigation.guiding.GuidanceEventList': {'Main_Instance': 1}, 'de.bmw.infotainment.vehicle.TPMS': {'1': 1},
    'de.bmw.infotainment.a4a.carplay.CarPlayManager': {'OtherInst': 1},
}}

with tempfile.TemporaryDirectory() as d:
    cat = os.path.join(d, 'someip-interfaces.json')
    with open(cat, 'w') as f:
        json.dump(catalog, f)
    m = build.manifest_for(json.loads(json.dumps(spec)))
    platform = json.dumps({k: m['proxies'][k] for k in build.PLATFORM_PROXIES})
    missing = build.fit_to_unit(m, spec, cat)
    p = m['proxies']
    ok(p['de.bmw.infotainment.vehicle.CDS']['attributes'] == {'statusEngineSpeed2': 'rs', 'readOnly': 'r', 'setIt': 'r'},
       'a missing field goes; s without a notifier, w without a setter go; a field with no access left goes; the rest stay')
    cds = [k for k in missing if k.startswith('de.bmw.infotainment.vehicle.CDS')]
    ok(len(cds) == 1 and all(x in cds[0] for x in ('statusBattery2', 'readOnly (s)', 'noRead (r)', 'setIt (w)')), 'what went is said: ' + str(cds))
    ok(p['de.bmw.infotainment.vehicle.TPMS']['instances'] == ['1'] and any('instance Gone' in k for k in missing), 'a missing instance goes')
    ok('de.bmw.infotainment.a4a.carplay.CarPlayManager' not in p and
       missing.get('de.bmw.infotainment.a4a.carplay.CarPlayManager: instance CarPlayManagerInst1') == 'CarPlay guiding',
       'an interface left with no instance goes')
    ok(len(cds) == 1 and missing[cds[0]] == 'these signals', 'a required interface\'s losses are said as "these signals"')
    ok('de.bmw.infotainment.drivingexcitement.Efficiencytainment2' not in p and
       missing.get('de.bmw.infotainment.drivingexcitement.Efficiencytainment2: displayPowerDrive2') == 'the power meter',
       'an interface left with nothing goes, with what the app loses')
    g = p['de.bmw.infotainment.navigation.guiding.GuidanceEventList']
    ok(g['methods'] == ['queryContent'] and g['broadcasts'] == ['changed'] and g['instances'] == 'Main_Instance',
       'a missing method goes; known methods, broadcasts and instances stay')
    ok('de.bmw.infrastructure.analytics.BasicDataSet' not in p and missing.get('de.bmw.infrastructure.analytics.BasicDataSet') == 'gearbox oil temperature',
       'a missing optional interface goes')
    ok('de.bmw.infotainment.checkcontrol.CheckControlMaster' in p and not any(k.startswith('de.bmw.infotainment.checkcontrol') for k in missing),
       'a missing required interface is left for the Store / installer')
    ok(json.dumps({k: p[k] for k in build.PLATFORM_PROXIES}) == platform, 'the platform\'s own proxies stay as they are')

    m2 = build.manifest_for(json.loads(json.dumps(spec)))
    before = json.dumps(m2)
    ok(build.fit_to_unit(m2, spec, os.path.join(d, 'none.json')) == {} and json.dumps(m2) == before, 'no catalog: nothing changes')
    with open(cat, 'w') as f:
        f.write('not json')
    ok(build.fit_to_unit(m2, spec, cat) == {} and json.dumps(m2) == before, 'an unreadable catalog: nothing changes')

# the car's controller (FrontCCU), which every app gets for the runtime's fallback: optional, so a unit without it
# (or without its field) still installs the app, and meta.json's "optional" names it
ccu = build.CCU_IFACE
s1 = build.kit_features({'id': 'c', 'signals': {}})
ok(s1['signals'][ccu].get(build.CCU_FIELD) == 'rs' and s1['signals'][ccu].get('_optional'), 'every app gets FrontCCU, optional')
s2 = build.kit_features({'id': 'c', 'signals': {ccu: {'other': 'rs'}}})
ok(s2['signals'][ccu] == {'other': 'rs', build.CCU_FIELD: 'rs'}, 'an app\'s own FrontCCU keeps its fields and gets the knob\'s')
with tempfile.TemporaryDirectory() as d:
    cat = os.path.join(d, 'someip-interfaces.json')
    with open(cat, 'w') as f:
        json.dump({'interfaces': {'de.bmw.infotainment.vehicle.CDS': {'fields': {}}}}, f)
    s3 = build.kit_features({'id': 'c', 'signals': {}})
    m3 = build.manifest_for(json.loads(json.dumps(s3)))
    ok(ccu in m3['proxies'], 'FrontCCU asked for where the unit has it')
    missing = build.fit_to_unit(m3, s3, cat)
    ok(ccu not in m3['proxies'] and ccu in missing, 'a unit without FrontCCU: it goes, the app installs: ' + str(missing))
    with open(cat, 'w') as f:
        json.dump({'interfaces': {ccu: {'fields': {'other': {'getter': {}}}}}}, f)
    m4 = build.manifest_for(json.loads(json.dumps(s3)))
    build.fit_to_unit(m4, s3, cat)
    ok(ccu not in m4['proxies'], 'a FrontCCU without the knob\'s field: nothing left, it goes')

print('fit_to_unit: %d checks, %d failed' % (checks, fails))
sys.exit(1 if fails else 0)
