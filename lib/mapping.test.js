'use strict';

const assert = require('node:assert/strict');
const mapping = require('./mapping');
const { devices, actions } = require('../test/helpers/mieleServer');

// the roles used by this adapter, all from the official list of state roles
const ROLES = [
    'button.pause',
    'button.start',
    'button.stop',
    'date.end',
    'indicator',
    'indicator.maintenance.alarm',
    'indicator.maintenance.unreach',
    'indicator.reachable',
    'indicator.working',
    'info.firmware',
    'info.model',
    'info.name',
    'info.serial',
    'info.status',
    'json',
    'level',
    'level.temperature',
    'sensor.door',
    'sensor.light',
    'switch.light',
    'switch.mode.boost',
    'switch.power',
    'text',
    'value',
    'value.battery',
    'value.energy',
    'value.interval',
    'value.temperature',
    'value.water',
];

// an appliance and actions with everything filled in
function full() {
    const device = devices()['000000000002'];
    const entry = { value_raw: 3, value_localized: 'three' };
    Object.assign(device.state, {
        status: { value_raw: 5, value_localized: 'In use' },
        ProgramID: entry,
        programType: entry,
        programPhase: entry,
        remainingTime: [1, 30],
        elapsedTime: [0, 10],
        targetTemperature: [{ value_raw: 6000 }],
        temperature: [{ value_raw: 5500 }],
        coreTemperature: [{ value_raw: 4000 }],
        coreTargetTemperature: [{ value_raw: 6000 }],
        light: 1,
        ambientLight: 2,
        ventilationStep: { value_raw: 2 },
        spinningSpeed: { value_raw: 1400 },
        dryingStep: entry,
        batteryLevel: 80,
        plateStep: [entry],
        ecoFeedback: {
            currentWaterConsumption: { value: 12, unit: 'l' },
            currentEnergyConsumption: { value: 0.9, unit: 'kWh' },
            waterForecast: 0.5,
            energyForecast: 0.25,
        },
    });
    return {
        device,
        actions: {
            processAction: [1, 2, 3, 4, 7],
            powerOn: true,
            light: [1, 2],
            ambientLight: [1, 2],
            targetTemperature: [{ zone: 1, min: 30, max: 90 }],
            ventilationStep: [1, 2, 3],
            modes: [0, 1],
            startTime: [
                [0, 0],
                [23, 59],
            ],
            programId: [3],
            deviceName: true,
        },
    };
}

describe('mapping', () => {
    const { device, actions: possible } = full();
    const now = Date.UTC(2026, 0, 1, 12, 0, 10);
    const { states } = mapping.deviceStates(device, now);
    const value = id => states.find(state => state.id === id)?.value;

    it('converts values', () => {
        assert.equal(value('temperature.zone1'), 55);
        assert.equal(value('temperature.coreZone1'), 40);
        assert.equal(value('time.remaining'), 90);
        assert.equal(value('time.estimatedEnd'), Date.UTC(2026, 0, 1, 13, 30));
        assert.equal(value('status.light'), true);
        assert.equal(value('status.ambientLight'), false);
        assert.equal(value('consumption.waterForecast'), 50);
        assert.equal(value('status.working'), true);
    });

    it('reports reachability and its inverse', () => {
        assert.equal(value('info.reachable'), true);
        assert.equal(value('info.unreachable'), false);
        const gone = mapping.deviceStates({ state: { status: { value_raw: 255 } } }).states;
        assert.equal(gone.find(state => state.id === 'info.reachable').value, false);
        assert.equal(gone.find(state => state.id === 'info.unreachable').value, true);
    });

    it('turns the markers for "no reading" into null', () => {
        for (const raw of [-32768, -32766, -3276800, null, undefined]) {
            assert.equal(mapping.toTemperature({ value_raw: raw }), null);
        }
        assert.equal(mapping.toTemperature({ value_raw: 0 }), 0);
        assert.equal(mapping.toMinutes([1]), null);
    });

    it('copes with an empty appliance', () => {
        assert.ok(mapping.deviceStates({}).states.length > 0);
        assert.deepEqual(mapping.controlStates(undefined), []);
    });

    it('translates every name into all languages', () => {
        const entry = { value_raw: 100, value_localized: 'x' };
        const lists = ['temperature', 'targetTemperature', 'coreTemperature', 'coreTargetTemperature', 'plateStep'];
        const { states: everything } = mapping.deviceStates({
            ident: { type: { value_raw: 1 } },
            state: Object.fromEntries(lists.map(key => [key, [entry, entry]])),
        });
        const all = [
            ...everything,
            ...mapping.controlStates({
                processAction: [1, 2, 3, 4, 6],
                powerOn: true,
                light: [1],
                ambientLight: [1],
                startTime: [0],
                ventilationStep: [1],
                modes: [1],
                targetTemperature: [{ zone: 2 }],
                deviceName: true,
            }),
        ];
        for (const name of [...all.map(state => state.common.name), ...Object.values(mapping.CHANNELS)]) {
            assert.equal(Object.keys(name).length, 11, name.en);
        }
        for (const [en, list] of Object.entries(require('./names').TRANSLATIONS)) {
            assert.equal(list.filter(Boolean).length, 9, en);
        }
    });

    it('defines every state completely and with known roles', () => {
        const all = [
            ...states,
            ...mapping.controlStates(possible),
            ...mapping.commonControlStates(),
            ...mapping.programControlStates(),
            mapping.programState([{ programId: 1 }]),
        ];
        const ids = new Set();
        for (const { id, common, value: current } of all) {
            assert.ok(!ids.has(id), `${id} twice`);
            ids.add(id);
            assert.ok(mapping.CHANNELS[id.split('.')[0]], `channel of ${id}`);
            assert.ok(ROLES.includes(common.role), `role ${common.role} of ${id}`);
            assert.equal(Object.keys(common.name).length, 11, `translations of ${id}`);
            if (common.role.startsWith('button')) {
                assert.equal(common.read, false, id);
                assert.equal(common.write, true, id);
            }
            if (/^(value|sensor|indicator)/.test(common.role)) {
                assert.equal(common.write, false, id);
            }
            if (/^(switch|sensor|indicator|button)/.test(common.role)) {
                assert.equal(common.type, 'boolean', id);
            }
            if (/^(value|level)/.test(common.role)) {
                assert.equal(common.type, 'number', id);
            }
            if (current !== null) {
                assert.equal(typeof current, common.type, id);
            }
        }
    });

    it('offers only the controls the appliance accepts', () => {
        const ids = mapping.controlStates(actions()['000000000001']).map(state => state.id);
        assert.deepEqual(ids, ['control.superFreezing', 'control.targetTemperatureZone1', 'control.name']);
    });

    it('derives switch positions from the state', () => {
        const state = status => ({ status: { value_raw: status } });
        assert.equal(mapping.controlValue('superCooling', state(146)), true);
        assert.equal(mapping.controlValue('superFreezing', state(14)), false);
        assert.equal(mapping.controlValue('power', state(1)), false);
        assert.equal(mapping.controlValue('startTime', { ...state(3), startTime: [7, 5] }), '07:05');
        assert.equal(mapping.controlValue('power', {}), undefined);
    });

    it('translates commands', () => {
        const body = (key, written) => mapping.toCommand(key, written)?.body;
        assert.deepEqual(body('start', true), { processAction: 1 });
        assert.equal(mapping.toCommand('start', false), null);
        assert.deepEqual(body('superCooling', false), { processAction: 7 });
        assert.deepEqual(body('light', true), { light: 1 });
        assert.deepEqual(body('power', false), { powerOff: true });
        assert.deepEqual(body('targetTemperatureZone2', '4'), { targetTemperature: [{ zone: 2, value: 4 }] });
        assert.deepEqual(body('startTime', '7:05'), { startTime: [7, 5] });
        assert.deepEqual(body('command', '{"modes":1}'), { modes: 1 });
        assert.equal(mapping.toCommand('programRequest', '{"programId":1}').target, 'programs');
    });

    it('rejects invalid values', () => {
        for (const [key, written] of [
            ['power', 'maybe'],
            ['targetTemperatureZone1', 'cold'],
            ['targetTemperatureZone1', ''],
            ['startTime', '7.05'],
            ['command', '[1]'],
            ['command', 'x'],
            ['unknown', 1],
        ]) {
            assert.throws(() => mapping.toCommand(key, written), `${key} ${written}`);
        }
    });
});
