'use strict';

const { NO_VALUE, STATUS, LIGHT } = require('./constants');
const { translated } = require('./names');

/**
 * @typedef {object} StateDefinition
 * @property {string} id - id below the device, e.g. "temperature.zone1"
 * @property {Partial<ioBroker.StateCommon>} common - object definition
 * @property {ioBroker.StateValue} value - current value, null if unknown
 * @property {boolean} [optional] - the object is only created once a value exists
 */

// appliance types without programs: fridges, freezers and wine units
const COOLING_TYPES = [19, 20, 21, 32, 33, 34, 68];

const CHANNELS = {
    info: translated('Appliance', 'Gerät'),
    status: translated('Status', 'Status'),
    signals: translated('Signals', 'Meldungen'),
    program: translated('Program', 'Programm'),
    time: translated('Times', 'Zeiten'),
    temperature: translated('Temperatures', 'Temperaturen'),
    consumption: translated('Consumption', 'Verbrauch'),
    plates: translated('Hob plates', 'Kochzonen'),
    control: translated('Control', 'Steuerung'),
};

/**
 * @param {any} value - raw API value
 * @returns {number | null} the number, null for missing values and the API's "no reading" markers
 */
function toNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && !NO_VALUE.includes(value) ? value : null;
}

/**
 * @param {any} entry - temperature entry with value_raw in hundredths of a degree
 * @returns {number | null} degrees Celsius
 */
function toTemperature(entry) {
    const raw = toNumber(entry?.value_raw);
    return raw === null ? null : raw / 100;
}

/**
 * @param {any} time - [hours, minutes]
 * @returns {number | null} minutes
 */
function toMinutes(time) {
    return Array.isArray(time) && time.length === 2 && time.every(part => Number.isInteger(part) && part >= 0)
        ? time[0] * 60 + time[1]
        : null;
}

/**
 * @param {any} value - raw light value
 * @returns {boolean | null} true if on, null if the appliance reports none
 */
function toLight(value) {
    if (value === LIGHT.ON) {
        return true;
    }
    return value === LIGHT.OFF ? false : null;
}

/**
 * @param {any} entry - object with value_localized
 * @returns {string} the translated text, empty if there is none
 */
function toText(entry) {
    const text = entry?.value_localized;
    return text === null || text === undefined ? '' : String(text);
}

/**
 * @param {string} id - state id below the device
 * @param {string} en - English name
 * @param {string} de - German name
 * @param {ioBroker.CommonType} type - value type
 * @param {string} role - state role
 * @param {ioBroker.StateValue} value - current value
 * @param {Partial<ioBroker.StateCommon> & {optional?: boolean}} [extra] - further object settings
 * @returns {StateDefinition} read-only state
 */
function reading(id, en, de, type, role, value, extra = {}) {
    const { optional, ...common } = extra;
    return {
        id,
        common: { name: translated(en, de), type, role, read: true, write: false, ...common },
        value: value === undefined ? null : value,
        optional,
    };
}

/**
 * Value list of a code with its translated text, so that visualizations show the text
 *
 * @param {any} entry - object with value_raw and value_localized
 * @returns {{states?: Record<string, string>}} common.states with the known pair
 */
function codeStates(entry) {
    const raw = toNumber(entry?.value_raw);
    const text = toText(entry);
    return raw === null || !text ? {} : { states: { [raw]: text } };
}

/**
 * Builds the read-only states of one appliance
 *
 * @param {any} device - appliance as delivered by the API: {ident, state}
 * @param {number} now - current time in milliseconds
 * @returns {{name: string, states: StateDefinition[]}} display name and states
 */
function deviceStates(device, now = Date.now()) {
    const ident = device?.ident || {};
    const state = device?.state || {};
    const label = ident.deviceIdentLabel || {};
    const module = ident.xkmIdentLabel || {};
    const type = toNumber(ident.type?.value_raw);
    const typeText = toText(ident.type);
    const name = ident.deviceName || typeText || label.techType || 'Miele';
    const status = toNumber(state.status?.value_raw);
    /** @type {StateDefinition[]} */
    const states = [];
    const add = definition => states.push(definition);

    add(reading('info.name', 'Name', 'Name', 'string', 'info.name', name));
    add(reading('info.type', 'Type code', 'Typ-Code', 'number', 'value', type, codeStates(ident.type)));
    add(reading('info.typeText', 'Type', 'Typ', 'string', 'text', typeText));
    add(reading('info.model', 'Model', 'Modell', 'string', 'info.model', label.techType || ''));
    add(reading('info.serial', 'Serial number', 'Seriennummer', 'string', 'info.serial', label.fabNumber || ''));
    add(reading('info.materialNumber', 'Material number', 'Materialnummer', 'string', 'text', label.matNumber || ''));
    add(
        reading(
            'info.moduleType',
            'Communication module',
            'Kommunikationsmodul',
            'string',
            'text',
            module.techType || '',
        ),
    );
    add(
        reading(
            'info.firmware',
            'Module firmware',
            'Firmware des Moduls',
            'string',
            'info.firmware',
            module.releaseVersion || '',
        ),
    );
    add(
        reading(
            'info.reachable',
            'Connected to Miele',
            'Mit Miele verbunden',
            'boolean',
            'indicator.reachable',
            status === null ? null : status !== STATUS.NOT_CONNECTED,
        ),
    );
    add(
        reading(
            'info.unreachable',
            'Not connected to Miele',
            'Nicht mit Miele verbunden',
            'boolean',
            'indicator.maintenance.unreach',
            status === null ? null : status === STATUS.NOT_CONNECTED,
        ),
    );

    add(reading('status.code', 'Status code', 'Status-Code', 'number', 'value', status, codeStates(state.status)));
    add(reading('status.text', 'Status', 'Status', 'string', 'info.status', toText(state.status)));
    const working = [
        STATUS.IN_USE,
        STATUS.SUPERCOOLING,
        STATUS.SUPERFREEZING,
        STATUS.SUPERHEATING,
        STATUS.SUPERCOOLING_SUPERFREEZING,
    ];
    add(
        reading(
            'status.working',
            'In operation',
            'In Betrieb',
            'boolean',
            'indicator.working',
            status === null ? null : working.includes(status),
        ),
    );
    for (const [key, en, de] of [
        ['fullRemoteControl', 'Full remote control enabled', 'Fernsteuerung freigegeben'],
        ['mobileStart', 'Mobile start enabled', 'MobileStart aktiv'],
        ['smartGrid', 'SmartGrid enabled', 'SmartGrid aktiv'],
    ]) {
        const flag = state.remoteEnable?.[key];
        add(
            reading(`status.${key}`, en, de, 'boolean', 'indicator', typeof flag === 'boolean' ? flag : null, {
                optional: true,
            }),
        );
    }
    add(reading('status.light', 'Light', 'Licht', 'boolean', 'sensor.light', toLight(state.light), { optional: true }));
    add(
        reading(
            'status.ambientLight',
            'Ambient light',
            'Ambientelicht',
            'boolean',
            'sensor.light',
            toLight(state.ambientLight),
            { optional: true },
        ),
    );
    add(
        reading(
            'status.ventilationStep',
            'Ventilation step',
            'Lüfterstufe',
            'number',
            'value',
            toNumber(state.ventilationStep?.value_raw),
            { optional: true },
        ),
    );
    add(
        reading(
            'status.spinningSpeed',
            'Spin speed',
            'Schleuderdrehzahl',
            'number',
            'value',
            toNumber(state.spinningSpeed?.value_raw),
            { unit: 'rpm', optional: true },
        ),
    );
    add(
        reading(
            'status.dryingStep',
            'Drying step',
            'Trockenstufe',
            'number',
            'value',
            toNumber(state.dryingStep?.value_raw),
            { ...codeStates(state.dryingStep), optional: true },
        ),
    );
    add(
        reading(
            'status.batteryLevel',
            'Battery',
            'Akkustand',
            'number',
            'value.battery',
            toNumber(state.batteryLevel),
            { unit: '%', optional: true },
        ),
    );

    for (const [key, field, en, de, role] of [
        ['door', 'signalDoor', 'Door open', 'Tür offen', 'sensor.door'],
        ['failure', 'signalFailure', 'Failure', 'Störung', 'indicator.maintenance.alarm'],
        ['info', 'signalInfo', 'Notification', 'Hinweis', 'indicator'],
    ]) {
        const flag = state[field];
        add(reading(`signals.${key}`, en, de, 'boolean', role, typeof flag === 'boolean' ? flag : null));
    }

    const hasPrograms = type === null || !COOLING_TYPES.includes(type);
    if (hasPrograms) {
        for (const [codeId, textId, field, en, de] of [
            ['id', 'name', 'ProgramID', 'Program', 'Programm'],
            ['type', 'typeText', 'programType', 'Program type', 'Programmart'],
            ['phase', 'phaseText', 'programPhase', 'Program phase', 'Programmphase'],
        ]) {
            const entry = state[field];
            add(
                reading(
                    `program.${codeId}`,
                    `${en} code`,
                    `${de} (Code)`,
                    'number',
                    'value',
                    toNumber(entry?.value_raw),
                    {
                        ...codeStates(entry),
                        optional: true,
                    },
                ),
            );
            add(
                reading(`program.${textId}`, en, de, 'string', 'text', toText(entry), {
                    optional: entry === undefined,
                }),
            );
        }
        const remaining = toMinutes(state.remainingTime);
        add(
            reading('time.remaining', 'Remaining time', 'Restzeit', 'number', 'value.interval', remaining, {
                unit: 'min',
                optional: true,
            }),
        );
        add(
            reading(
                'time.elapsed',
                'Elapsed time',
                'Laufzeit',
                'number',
                'value.interval',
                toMinutes(state.elapsedTime),
                { unit: 'min', optional: true },
            ),
        );
        add(
            reading(
                'time.startIn',
                'Delayed start in',
                'Startvorwahl in',
                'number',
                'value.interval',
                toMinutes(state.startTime),
                { unit: 'min', optional: true },
            ),
        );
        const running = status === STATUS.IN_USE || status === STATUS.PAUSE;
        add(
            reading(
                'time.estimatedEnd',
                'Expected end',
                'Voraussichtliches Ende',
                'number',
                'date.end',
                // rounded to the minute, the API only reports whole minutes
                running && remaining ? Math.round(now / 60_000 + remaining) * 60_000 : null,
                { optional: true },
            ),
        );
    }

    for (const [field, prefix, en, de] of [
        ['temperature', 'zone', 'Temperature', 'Temperatur'],
        ['targetTemperature', 'targetZone', 'Target temperature', 'Solltemperatur'],
        ['coreTemperature', 'coreZone', 'Core temperature', 'Kerntemperatur'],
        ['coreTargetTemperature', 'coreTargetZone', 'Core target temperature', 'Soll-Kerntemperatur'],
    ]) {
        const list = Array.isArray(state[field]) ? state[field] : [];
        list.forEach((entry, index) => {
            const zone = index + 1;
            add(
                reading(
                    `temperature.${prefix}${zone}`,
                    `${en} zone ${zone}`,
                    `${de} Zone ${zone}`,
                    'number',
                    'value.temperature',
                    toTemperature(entry),
                    { unit: '°C', optional: true },
                ),
            );
        });
    }

    const eco = state.ecoFeedback;
    for (const [key, value, en, de, role, unit] of [
        ['water', eco?.currentWaterConsumption?.value, 'Water used', 'Wasserverbrauch', 'value.water', 'l'],
        ['energy', eco?.currentEnergyConsumption?.value, 'Energy used', 'Energieverbrauch', 'value.energy', 'kWh'],
        ['waterForecast', eco?.waterForecast, 'Water forecast', 'Wasserprognose', 'value', '%'],
        ['energyForecast', eco?.energyForecast, 'Energy forecast', 'Energieprognose', 'value', '%'],
    ]) {
        let number = toNumber(value);
        // the forecasts are fractions of 1
        if (number !== null && String(key).endsWith('Forecast')) {
            number = Math.round(number * 100);
        }
        add(
            reading(`consumption.${key}`, String(en), String(de), 'number', String(role), number, {
                unit: String(unit),
                optional: true,
            }),
        );
    }

    if (Array.isArray(state.plateStep)) {
        state.plateStep.forEach((entry, index) => {
            add(
                reading(
                    `plates.plate${index + 1}`,
                    `Plate ${index + 1}`,
                    `Kochzone ${index + 1}`,
                    'string',
                    'text',
                    toText(entry),
                    {
                        optional: true,
                    },
                ),
            );
        });
    }
    return { name, states };
}

/** Writable states whose value follows from the appliance state */
const DERIVED_CONTROLS = [
    'superFreezing',
    'superCooling',
    'power',
    'light',
    'ambientLight',
    'ventilationStep',
    'startTime',
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(zone => `targetTemperatureZone${zone}`),
];

/**
 * Current value of a writable state, derived from the appliance state
 *
 * @param {string} key - name below "control"
 * @param {any} state - appliance state of the API
 * @returns {ioBroker.StateValue | undefined} value, undefined if the state says nothing about it
 */
function controlValue(key, state) {
    const status = toNumber(state?.status?.value_raw);
    if (status === null) {
        return undefined;
    }
    if (key === 'superFreezing') {
        return status === STATUS.SUPERFREEZING || status === STATUS.SUPERCOOLING_SUPERFREEZING;
    }
    if (key === 'superCooling') {
        return status === STATUS.SUPERCOOLING || status === STATUS.SUPERCOOLING_SUPERFREEZING;
    }
    if (key === 'power') {
        return status !== STATUS.OFF && status !== STATUS.NOT_CONNECTED;
    }
    if (key === 'light' || key === 'ambientLight') {
        return toLight(state[key]) ?? undefined;
    }
    if (key === 'ventilationStep') {
        return toNumber(state.ventilationStep?.value_raw) ?? undefined;
    }
    const zone = /^targetTemperatureZone(\d)$/.exec(key);
    if (zone) {
        return toTemperature(state.targetTemperature?.[Number(zone[1]) - 1]) ?? undefined;
    }
    if (key === 'startTime') {
        const minutes = toMinutes(state.startTime);
        return minutes === null
            ? undefined
            : `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    }
    return undefined;
}

/**
 * @param {string} key - name below "control"
 * @param {string} en - English name
 * @param {string} de - German name
 * @param {ioBroker.CommonType} type - value type
 * @param {string} role - state role
 * @param {Partial<ioBroker.StateCommon>} [extra] - further object settings
 * @returns {StateDefinition} writable state without value
 */
function writable(key, en, de, type, role, extra = {}) {
    return {
        id: `control.${key}`,
        common: { name: translated(en, de), type, role, read: !role.startsWith('button'), write: true, ...extra },
        value: null,
    };
}

/**
 * Builds the writable states an appliance supports according to its currently accepted actions.
 * The API only lists what is possible right now, so states are added over time and never removed.
 *
 * @param {any} actions - answer of the actions event for one appliance
 * @returns {StateDefinition[]} writable states
 */
function controlStates(actions) {
    /** @type {StateDefinition[]} */
    const states = [];
    const process = Array.isArray(actions?.processAction) ? actions.processAction : [];
    const has = (...codes) => codes.some(code => process.includes(code));
    if (has(1)) {
        states.push(writable('start', 'Start', 'Starten', 'boolean', 'button.start'));
    }
    if (has(2)) {
        states.push(writable('stop', 'Stop', 'Stoppen', 'boolean', 'button.stop'));
    }
    if (has(3)) {
        states.push(writable('pause', 'Pause', 'Pausieren', 'boolean', 'button.pause'));
    }
    if (has(4, 5)) {
        states.push(writable('superFreezing', 'SuperFreezing', 'SuperFrost', 'boolean', 'switch.mode.boost'));
    }
    if (has(6, 7)) {
        states.push(writable('superCooling', 'SuperCooling', 'SuperKühlen', 'boolean', 'switch.mode.boost'));
    }
    if (actions?.powerOn || actions?.powerOff) {
        states.push(writable('power', 'Power', 'Eingeschaltet', 'boolean', 'switch.power'));
    }
    if (actions?.light?.length) {
        states.push(writable('light', 'Light', 'Licht', 'boolean', 'switch.light'));
    }
    if (actions?.ambientLight?.length) {
        states.push(writable('ambientLight', 'Ambient light', 'Ambientelicht', 'boolean', 'switch.light'));
    }
    for (const entry of Array.isArray(actions?.targetTemperature) ? actions.targetTemperature : []) {
        if (Number.isInteger(entry?.zone) && entry.zone >= 1 && entry.zone <= 9) {
            states.push(
                writable(
                    `targetTemperatureZone${entry.zone}`,
                    `Set temperature zone ${entry.zone}`,
                    `Solltemperatur setzen Zone ${entry.zone}`,
                    'number',
                    'level.temperature',
                    {
                        unit: '°C',
                        ...(Number.isFinite(entry.min) ? { min: entry.min } : {}),
                        ...(Number.isFinite(entry.max) ? { max: entry.max } : {}),
                    },
                ),
            );
        }
    }
    const list = values => Object.fromEntries(values.map(value => [value, String(value)]));
    if (actions?.ventilationStep?.length) {
        states.push(
            writable('ventilationStep', 'Set ventilation step', 'Lüfterstufe setzen', 'number', 'level', {
                states: list(actions.ventilationStep),
            }),
        );
    }
    if (actions?.modes?.length) {
        states.push(writable('mode', 'Mode', 'Betriebsart', 'number', 'level', { states: list(actions.modes) }));
    }
    if (actions?.startTime?.length) {
        states.push(writable('startTime', 'Delayed start (HH:MM)', 'Startvorwahl (HH:MM)', 'string', 'text'));
    }
    if (actions?.deviceName) {
        states.push(writable('name', 'Rename appliance', 'Gerät umbenennen', 'string', 'text'));
    }
    return states;
}

/** @returns {StateDefinition[]} states every appliance gets below "control" */
function commonControlStates() {
    return [
        reading(
            'control.availableActions',
            'Currently accepted actions',
            'Momentan mögliche Befehle',
            'string',
            'json',
            '{}',
        ),
        reading(
            'control.lastResult',
            'Result of the last command',
            'Ergebnis des letzten Befehls',
            'string',
            'text',
            '',
        ),
        writable('command', 'Send actions as JSON', 'Aktion als JSON senden', 'string', 'json'),
    ];
}

/** @returns {StateDefinition[]} states of appliances that can start programs */
function programControlStates() {
    return [writable('programRequest', 'Start program as JSON', 'Programm als JSON starten', 'string', 'json')];
}

/**
 * @param {Array<{programId: number, program?: string}>} programs - programs of the appliance
 * @returns {StateDefinition} state to select and start a program
 */
function programState(programs) {
    return writable('program', 'Start program', 'Programm starten', 'number', 'level', {
        states: Object.fromEntries(programs.map(entry => [entry.programId, entry.program || String(entry.programId)])),
    });
}

/**
 * Translates a written state into an API request
 *
 * @param {string} key - name below "control"
 * @param {ioBroker.StateValue} value - written value
 * @returns {{target: 'actions' | 'programs', body: object} | null} request, null if nothing has to be sent
 */
function toCommand(key, value) {
    const actions = (/** @type {object} */ body) => ({ target: /** @type {const} */ ('actions'), body });
    const fail = expected => {
        throw new Error(`"${value}" is not valid, expected ${expected}`);
    };
    const bool = () => {
        if (value === true || value === 'true' || value === 1) {
            return true;
        }
        if (value === false || value === 'false' || value === 0) {
            return false;
        }
        return fail('true or false');
    };
    const number = () => {
        const result = typeof value === 'number' ? value : Number(String(value).trim() || NaN);
        return Number.isFinite(result) ? result : fail('a number');
    };
    const json = () => {
        try {
            const body = JSON.parse(String(value));
            if (body && typeof body === 'object' && !Array.isArray(body)) {
                return body;
            }
        } catch {
            // reported below
        }
        return fail('a JSON object');
    };

    switch (key) {
        case 'start':
        case 'stop':
        case 'pause': {
            const code = { start: 1, stop: 2, pause: 3 }[key];
            return bool() ? actions({ processAction: code }) : null;
        }
        case 'superFreezing':
            return actions({ processAction: bool() ? 4 : 5 });
        case 'superCooling':
            return actions({ processAction: bool() ? 6 : 7 });
        case 'power':
            return actions(bool() ? { powerOn: true } : { powerOff: true });
        case 'light':
        case 'ambientLight':
            return actions({ [key]: bool() ? LIGHT.ON : LIGHT.OFF });
        case 'ventilationStep':
            return actions({ ventilationStep: number() });
        case 'mode':
            return actions({ modes: number() });
        case 'startTime': {
            const match = /^(\d{1,2}):([0-5]\d)$/.exec(String(value).trim());
            return match ? actions({ startTime: [Number(match[1]), Number(match[2])] }) : fail('HH:MM');
        }
        case 'name':
            return actions({ deviceName: String(value) });
        case 'command':
            return actions(json());
        case 'program':
            return { target: /** @type {const} */ ('programs'), body: { programId: number() } };
        case 'programRequest':
            return { target: /** @type {const} */ ('programs'), body: json() };
        default: {
            const zone = /^targetTemperatureZone(\d)$/.exec(key);
            if (!zone) {
                throw new Error(`Unknown command "${key}"`);
            }
            return actions({ targetTemperature: [{ zone: Number(zone[1]), value: number() }] });
        }
    }
}

module.exports = {
    CHANNELS,
    DERIVED_CONTROLS,
    deviceStates,
    controlStates,
    commonControlStates,
    programControlStates,
    programState,
    controlValue,
    toCommand,
    toNumber,
    toTemperature,
    toMinutes,
};
