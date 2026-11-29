'use strict';

// Runs the complete adapter with an in-memory replacement of the ioBroker databases
// against an imitation of the Miele API.

const assert = require('node:assert/strict');
const Module = require('node:module');
const { startServer, until } = require('./test/helpers/mieleServer');

class FakeAdapter {
    constructor(options) {
        this.name = options.name;
        this.namespace = `${options.name}.0`;
        this.version = '0.0.0';
        this.FORBIDDEN_CHARS = /[^._\-/ :!#$%&()+=@^{}|~\p{Ll}\p{Lu}\p{Nd}]+/gu;
        this.handlers = {};
        this.objects = new Map();
        this.states = new Map();
        this.replies = [];
        this.messages = [];
        this.config = {};
        const log = level => text => this.messages.push({ level, text: String(text) });
        this.log = { error: log('error'), warn: log('warn'), info: log('info'), debug: log('debug') };
    }
    on(event, handler) {
        this.handlers[event] = handler;
    }
    setTimeout(callback, ms) {
        return setTimeout(callback, ms);
    }
    clearTimeout(timer) {
        clearTimeout(timer);
    }
    setState(fullId, value, ack) {
        const id = fullId.startsWith(`${this.namespace}.`) ? fullId.slice(this.namespace.length + 1) : fullId;
        const state = value && typeof value === 'object' ? value : { val: value, ack };
        this.states.set(id, { val: state.val, ack: state.ack });
        return Promise.resolve();
    }
    setStateChangedAsync(id, value, ack) {
        return this.setState(id, value, ack);
    }
    getStateAsync(id) {
        return Promise.resolve(this.states.get(id) || null);
    }
    getObjectAsync(id) {
        return Promise.resolve(this.objects.get(id) || null);
    }
    getForeignObjectAsync(id) {
        if (id === 'system.adapter.mielecloudservice.0') {
            return Promise.resolve({ native: { Client_ID: 'old-client' } });
        }
        return Promise.resolve({ common: { language: 'de' } });
    }
    extendObjectAsync(id, object) {
        const old = this.objects.get(id) || {};
        const common = { ...old.common, ...object.common };
        if (old.common?.states || object.common?.states) {
            common.states = { ...old.common?.states, ...object.common?.states };
        }
        this.objects.set(id, { ...old, ...object, common });
        return Promise.resolve();
    }
    subscribeStatesAsync() {
        return Promise.resolve();
    }
    encrypt(text) {
        return Buffer.from(text).toString('base64');
    }
    decrypt(text) {
        return Buffer.from(text, 'base64').toString();
    }
    sendTo(to, command, answer) {
        this.replies.push({ command, answer });
    }
    val(id) {
        return this.states.get(id)?.val;
    }
    /** writes a state like a user or script does */
    async command(id, val) {
        this.states.set(id, { val, ack: false });
        await this.handlers.stateChange(`${this.namespace}.${id}`, { val, ack: false });
    }
}

function loadAdapter(overrides) {
    const load = Module._load;
    Module._load = function (request, ...rest) {
        return request === '@iobroker/adapter-core' ? { Adapter: FakeAdapter } : load.call(this, request, ...rest);
    };
    try {
        delete require.cache[require.resolve('./main')];
        return require('./main')({}, overrides);
    } finally {
        Module._load = load;
    }
}

describe('adapter', function () {
    this.timeout(15_000);
    const freezer = '000000000001';
    const dishwasher = '000000000002';
    let server;
    let adapter;
    let overrides;

    before(async () => {
        server = await startServer();
        overrides = { baseUrl: server.baseUrl, endpoints: server.endpoints, timing: { first: 50, max: 200 } };
        adapter = loadAdapter(overrides);
        adapter.config = {
            clientId: 'client',
            clientSecret: 'secret',
            country: 'ch',
            language: 'auto',
            provider: 'auto',
        };
        await adapter.handlers.ready();
    });

    after(async () => {
        await new Promise(resolve => adapter.handlers.unload(resolve));
        await server.close();
    });

    it('asks for a login when there is none', () => {
        assert.equal(adapter.val('info.connection'), false);
        assert.ok(adapter.messages.some(m => m.level === 'warn' && m.text.includes('Not signed in')));
        assert.equal(server.log.eventRequests, 0);
    });

    const send = (command, message) => adapter.handlers.message({ command, message, from: 'admin', callback: {} });

    it('shows the login state and takes over the client ID of the old adapter', async () => {
        await send('getStatus');
        assert.match(adapter.replies.at(-1).answer.text, /Nicht angemeldet/);
        await send('importClientId');
        assert.deepEqual(adapter.replies.at(-1).answer, { native: { clientId: 'old-client' } });
    });

    it('signs in with one click through the redirect page of admin', async () => {
        await send('getLoginUrl', { _origin: 'javascript:alert(1)' });
        assert.match(adapter.replies.at(-1).answer.error, /manual login/);
        await send('getLoginUrl', { _origin: 'http://iobroker:8081/' });
        const url = new URL(adapter.replies.at(-1).answer.openUrl);
        const redirect = 'http://iobroker:8081/oauth2_callbacks/miele-cloud.0/';
        assert.equal(url.searchParams.get('redirect_uri'), redirect);

        await send('oauth2Callback', { code: 'good-code', state: 'wrong' });
        assert.ok(adapter.replies.at(-1).answer.error);
        assert.equal(server.log.eventRequests, 0);

        await send('oauth2Callback', { code: 'good-code', state: url.searchParams.get('state') });
        assert.match(adapter.replies.at(-1).answer.result, /angemeldet/);
        await until(() => adapter.val('info.connection') === true, 'connection');
        assert.equal(server.log.tokenRequests.at(-1).redirect_uri, redirect);
        await send('getStatus');
        assert.match(adapter.replies.at(-1).answer.text, /gültig bis/);

        // back to the situation without a login for the following tests
        await new Promise(resolve => adapter.handlers.unload(resolve));
        server.log.eventRequests = 0;
        const { config } = adapter;
        adapter = loadAdapter(overrides);
        adapter.config = config;
        await adapter.handlers.ready();
    });

    it('builds the manual login address and rejects a wrong code', async () => {
        await send('getLoginUrl', { manual: true });
        const url = new URL(adapter.replies.at(-1).answer.openUrl);
        assert.equal(url.searchParams.get('client_id'), 'client');
        assert.equal(url.searchParams.get('response_type'), 'code');
        assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost');
        assert.ok(url.searchParams.get('state'));
        this.state = url.searchParams.get('state');

        await adapter.handlers.message({
            command: 'completeLogin',
            from: 'admin',
            callback: {},
            message: { response: `http://localhost/?code=bad&state=${url.searchParams.get('state')}` },
        });
        assert.match(adapter.replies.at(-1).answer.error, /400/);
    });

    it('signs in with the pasted address and creates the appliances', async () => {
        await send('getLoginUrl', { manual: true });
        const state = new URL(adapter.replies.at(-1).answer.openUrl).searchParams.get('state');
        await adapter.handlers.message({
            command: 'completeLogin',
            from: 'admin',
            callback: {},
            message: { response: `http://localhost/?code=good-code&state=${state}` },
        });
        assert.deepEqual(adapter.replies.at(-1).answer, { result: 'ok' });
        await until(() => adapter.val('info.connection') === true, 'connection');
        await until(() => adapter.objects.has(`${freezer}.control.superFreezing`), 'controls');
        await adapter.queue;

        assert.equal(adapter.val(`${freezer}.temperature.zone1`), -18.07);
        assert.equal(adapter.val(`${freezer}.temperature.targetZone1`), -18);
        assert.equal(adapter.val(`${freezer}.control.targetTemperatureZone1`), -18);
        assert.equal(adapter.val(`${freezer}.control.superFreezing`), false);
        assert.equal(adapter.val(`${freezer}.signals.door`), false);
        assert.equal(adapter.val(`${freezer}.info.reachable`), true);
        assert.equal(adapter.objects.get(`${freezer}.control.targetTemperatureZone1`).common.min, -26);
        assert.equal(adapter.objects.get(freezer).common.name, 'Freezer');
        // no reading means no object
        assert.ok(!adapter.objects.has(`${freezer}.temperature.zone2`));
        // fridges and freezers have no programs
        assert.ok(!adapter.objects.has(`${freezer}.program.id`));
        assert.ok(adapter.objects.has(`${dishwasher}.program.id`));
        assert.equal(adapter.val(`${dishwasher}.control.power`), false);
        // the tokens are not stored in clear text
        assert.ok(!adapter.val('info.tokenData').includes('refresh-'));
        assert.ok(adapter.val('info.tokenExpires') > Date.now());
    });

    it('creates every object with a parent', () => {
        for (const id of adapter.objects.keys()) {
            const parts = id.split('.');
            for (let i = 1; i < parts.length; i++) {
                assert.ok(adapter.objects.has(parts.slice(0, i).join('.')), `parent of ${id}`);
            }
        }
    });

    it('sends commands', async () => {
        await adapter.command(`${freezer}.control.superFreezing`, true);
        await adapter.command(`${freezer}.control.targetTemperatureZone1`, -20);
        await adapter.command(`${dishwasher}.control.power`, true);
        assert.deepEqual(server.log.commands, [
            { device: freezer, target: 'actions', body: { processAction: 4 } },
            { device: freezer, target: 'actions', body: { targetTemperature: [{ zone: 1, value: -20 }] } },
            { device: dishwasher, target: 'actions', body: { powerOn: true } },
        ]);
        assert.equal(adapter.val(`${freezer}.control.lastResult`), 'targetTemperatureZone1: OK');
    });

    it('reports a rejected command and shows the real state again', async () => {
        server.rejectCommands = true;
        await adapter.command(`${freezer}.control.superFreezing`, true);
        server.rejectCommands = false;
        assert.deepEqual(adapter.states.get(`${freezer}.control.superFreezing`), { val: false, ack: true });
        assert.match(adapter.val(`${freezer}.control.lastResult`), /Command not possible right now/);
    });

    it('follows events and loads programs once the appliance is on', async () => {
        server.devices[dishwasher].state.status = { value_raw: 2, value_localized: 'On' };
        server.devices[freezer].state.status = { value_raw: 13, value_localized: 'SuperFreezing' };
        server.devices[freezer].state.signalDoor = true;
        server.actions[dishwasher].programId = [6];
        server.send('actions', server.actions);
        server.send('devices', server.devices);
        await until(() => adapter.objects.has(`${dishwasher}.control.program`), 'program list');
        await adapter.queue;
        assert.equal(adapter.val(`${freezer}.control.superFreezing`), true);
        assert.equal(adapter.val(`${freezer}.signals.door`), true);
        assert.deepEqual(adapter.objects.get(`${dishwasher}.control.program`).common.states, { 6: 'ECO' });
        assert.deepEqual(adapter.objects.get(`${dishwasher}.status.code`).common.states, { 1: 'Off', 2: 'On' });
        assert.equal(server.log.programRequests, 1);
        await adapter.command(`${dishwasher}.control.program`, 6);
        assert.deepEqual(server.log.commands.at(-1), {
            device: dishwasher,
            target: 'programs',
            body: { programId: 6 },
        });
    });

    it('does not flicker while a command is being carried out', async () => {
        server.devices[freezer].state.status = { value_raw: 5, value_localized: 'In use' };
        server.send('devices', server.devices);
        await until(() => adapter.val(`${freezer}.control.superFreezing`) === false, 'normal operation');
        await adapter.command(`${freezer}.control.superFreezing`, true);
        // the appliance still reports the old situation
        server.devices[freezer].state.signalDoor = false;
        server.send('devices', server.devices);
        await until(() => adapter.val(`${freezer}.signals.door`) === false, 'event');
        await adapter.queue;
        assert.equal(adapter.val(`${freezer}.control.superFreezing`), true);
        server.devices[freezer].state.status = { value_raw: 13, value_localized: 'SuperFreezing' };
        server.devices[freezer].state.signalDoor = true;
        server.send('devices', server.devices);
        await until(() => adapter.val(`${freezer}.signals.door`) === true, 'confirmation');
        await adapter.queue;
        assert.equal(adapter.val(`${freezer}.control.superFreezing`), true);
    });

    it('updates controls created earlier although Miele does not list them after a restart', async () => {
        const { config, objects, states } = adapter;
        await new Promise(resolve => adapter.handlers.unload(resolve));
        states.set(`${freezer}.control.superFreezing`, { val: false, ack: true });
        const listed = server.actions[freezer].processAction;
        server.actions[freezer].processAction = [];
        adapter = loadAdapter(overrides);
        Object.assign(adapter, { config, objects, states });
        await adapter.handlers.ready();
        await until(() => adapter.val(`${freezer}.control.superFreezing`) === true, 'refreshed control');
        server.actions[freezer].processAction = listed;
        server.log.eventRequests = 1;
    });

    it('reconnects after an interruption and logs the cause', async () => {
        adapter.messages.length = 0;
        server.drop();
        await until(() => server.log.eventRequests === 2 && adapter.val('info.connection') === true, 'reconnect');
        const warnings = adapter.messages.filter(m => m.level === 'warn');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0].text, /Connection to Miele lost after .* Cause: /);
        assert.ok(adapter.messages.some(m => m.level === 'info' && m.text.includes('Connected to Miele again')));
    });

    it('keeps the login over a restart', async () => {
        await new Promise(resolve => adapter.handlers.unload(resolve));
        assert.equal(adapter.val('info.connection'), false);
        const stored = adapter.states.get('info.tokenData');
        const { config } = adapter;
        adapter = loadAdapter(overrides);
        adapter.config = config;
        adapter.states.set('info.tokenData', stored);
        const before = server.log.tokenRequests.length;
        await adapter.handlers.ready();
        await until(() => adapter.val('info.connection') === true, 'connection');
        assert.equal(server.log.tokenRequests.length, before);
    });

    it('never writes secrets to the log', () => {
        const text = adapter.messages.map(m => m.text).join('\n');
        assert.doesNotMatch(text, /secret|access-\d|refresh-\d|good-code/);
    });
});
