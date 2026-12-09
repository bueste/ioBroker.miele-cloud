'use strict';

/*
 * Created with @iobroker/create-adapter v3.1.5
 */

const utils = require('@iobroker/adapter-core');

const { MieleApi } = require('./lib/api');
const { TokenManager, selectProvider, MANUAL_REDIRECT } = require('./lib/auth');
const { EventStream } = require('./lib/eventStream');
const { describeError } = require('./lib/errors');
const mapping = require('./lib/mapping');
const { API_BASE_URL, API_LANGUAGES, STATUS } = require('./lib/constants');

const TOKEN_STATE = 'info.tokenData';
// after a command the appliance needs a moment, older values are not shown during this time
const COMMAND_SETTLE_TIME = 90_000;
const OLD_ADAPTER = 'system.adapter.mielecloudservice.0';

// answers shown on the settings page and on the page after the login
const TEXTS = {
    signedIn: { en: 'Signed in at Miele, login valid until', de: 'Bei Miele angemeldet, Anmeldung gültig bis' },
    renewed: { en: 'It is renewed automatically.', de: 'Sie wird automatisch erneuert.' },
    notSignedIn: {
        en: 'Not signed in. Press "Sign in at Miele".',
        de: 'Nicht angemeldet. Auf "Bei Miele anmelden" klicken.',
    },
    credentials: {
        en: 'Enter client ID and client secret and save the settings first.',
        de: 'Zuerst Client-ID und Client-Secret eintragen und die Einstellungen speichern.',
    },
    loginDone: {
        en: 'Signed in at Miele. You can close this window.',
        de: 'Bei Miele angemeldet. Dieses Fenster kann geschlossen werden.',
    },
    noOldAdapter: {
        en: 'No client ID of the mielecloudservice adapter found.',
        de: 'Keine Client-ID des Adapters mielecloudservice gefunden.',
    },
};

/**
 * @typedef {object} Appliance
 * @property {string} id - serial number as used by the API
 * @property {any} [data] - last {ident, state} of the API
 * @property {any} [actions] - last accepted actions
 * @property {boolean} programsRequested - the programs were asked for since the appliance was switched on
 * @property {Set<string>} controls - existing writable states that follow the appliance state
 * @property {Map<string, {value: ioBroker.StateValue, until: number}>} pending - commands not yet reported back
 */

class MieleCloud extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     * @param {{baseUrl?: string, endpoints?: any, timing?: any}} [overrides] - other servers and durations for tests
     */
    constructor(options, overrides = {}) {
        super({
            ...options,
            name: 'miele-cloud',
        });
        this.overrides = overrides;
        /** @type {TokenManager | null} */
        this.auth = null;
        /** @type {MieleApi | null} */
        this.api = null;
        /** @type {EventStream | null} */
        this.stream = null;
        /** keyed by the object id of the appliance */
        /** @type {Map<string, Appliance>} */
        this.appliances = new Map();
        /** definitions of the objects created since the start */
        /** @type {Map<string, string>} */
        this.knownObjects = new Map();
        /** codes and texts seen per state */
        /** @type {Map<string, Record<string, string>>} */
        this.codeLists = new Map();
        /** @type {Set<string>} optional states looked up and not found */
        this.absentObjects = new Set();
        // timers of the adapter, they are cleared by the controller when the instance stops
        this.timers = {
            setTimeout: (callback, ms) => this.setTimeout(callback, ms),
            clearTimeout: timer => timer && this.clearTimeout(timer),
        };
        /** events are processed one after the other */
        /** @type {Promise<void>} */
        this.queue = Promise.resolve();
        this.unloading = false;
        this.systemLanguage = 'en';

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /** Starts the adapter */
    async onReady() {
        await this.setState('info.connection', false, true);
        const system = await this.getForeignObjectAsync('system.config');
        this.systemLanguage = system?.common?.language || 'en';
        const { clientId, clientSecret, country } = this.config;
        if (!clientId || !clientSecret) {
            this.log.warn(
                'Client ID and client secret are missing. Please register an application at https://developer.miele.com and enter both in the instance settings.',
            );
            return;
        }
        const provider = selectProvider(this.config.provider, country);
        this.auth = new TokenManager({
            provider,
            clientId,
            clientSecret,
            endpoints: this.overrides.endpoints,
            storage: { load: () => this.loadTokens(), save: data => this.saveTokens(data) },
            timers: this.timers,
            log: this.log,
            onLoginRequired: () => {
                this.stream?.stop();
                this.setConnected(false);
            },
        });
        this.api = new MieleApi({
            baseUrl: this.overrides.baseUrl || API_BASE_URL,
            getAccessToken: () => /** @type {TokenManager} */ (this.auth).getAccessToken(),
            userAgent: `ioBroker.miele-cloud/${this.version || '0'}`,
            language: this.getLanguage(),
        });
        await this.subscribeStatesAsync('*.control.*');

        if (await this.auth.init()) {
            this.startStream();
        } else {
            this.log.warn('Not signed in at Miele yet. Open the instance settings and press "Sign in at Miele".');
        }
    }

    /** @returns {string} configured language, otherwise the language of the system */
    getLanguage() {
        const configured = this.config.language;
        const language = !configured || configured === 'auto' ? this.systemLanguage : configured;
        return API_LANGUAGES.includes(language) ? language : 'en';
    }

    /**
     * @param {keyof typeof TEXTS} key - text
     * @returns {string} the text in German or English, depending on the system
     */
    text(key) {
        return TEXTS[key][this.systemLanguage === 'de' ? 'de' : 'en'];
    }

    /** @returns {Promise<any>} stored login, null if there is none or it cannot be read */
    async loadTokens() {
        const state = await this.getStateAsync(TOKEN_STATE);
        if (!state?.val) {
            return null;
        }
        try {
            return JSON.parse(this.decrypt(String(state.val)));
        } catch {
            this.log.warn('The stored login cannot be read, please sign in again.');
            return null;
        }
    }

    /**
     * @param {any} data - login to store, encrypted with the secret of this installation
     */
    async saveTokens(data) {
        await this.setState(TOKEN_STATE, this.encrypt(JSON.stringify(data)), true);
        if (data?.tokens) {
            await this.setState('info.tokenExpires', data.tokens.expiresAt, true);
        }
    }

    /** (Re)starts the event stream */
    startStream() {
        this.stream?.stop();
        const api = /** @type {MieleApi} */ (this.api);
        this.stream = new EventStream({
            open: signal => api.openEventStream(signal),
            onEvent: (name, data) => this.enqueue(() => this.handleEvent(name, data)),
            onConnection: connected => this.setConnected(connected),
            onUnauthorized: () => /** @type {TokenManager} */ (this.auth).refresh(true),
            timers: this.timers,
            log: this.log,
            timing: this.overrides.timing,
        });
        this.stream.start();
    }

    /**
     * @param {boolean} connected - state of the event stream
     */
    setConnected(connected) {
        if (!this.unloading) {
            this.setState('info.connection', connected, true)?.catch(error => this.log.debug(error.message));
        }
    }

    /**
     * @param {() => Promise<void>} task - work to run after the previous one
     * @returns {Promise<void>} resolves when the task is done
     */
    enqueue(task) {
        this.queue = this.queue.then(task).catch(error => {
            if (!this.unloading) {
                this.log.error(`Processing failed: ${error.stack || error}`);
            }
        });
        return this.queue;
    }

    /**
     * @param {string} name - name of the event
     * @param {any} data - parsed data of the event
     */
    async handleEvent(name, data) {
        if (this.unloading || !data || typeof data !== 'object') {
            return;
        }
        if (name === 'devices') {
            for (const [deviceId, device] of Object.entries(data)) {
                await this.updateAppliance(deviceId, device);
            }
            for (const [objectId, appliance] of this.appliances) {
                if (!(appliance.id in data) && appliance.data) {
                    await this.setStateChangedAsync(`${objectId}.info.reachable`, false, true);
                    await this.setStateChangedAsync(`${objectId}.info.unreachable`, true, true);
                }
            }
        } else if (name === 'actions') {
            for (const [deviceId, actions] of Object.entries(data)) {
                await this.updateActions(deviceId, actions);
            }
        } else if (name === 'error') {
            this.log.warn(`Miele reported an error: ${JSON.stringify(data).slice(0, 300)}`);
        } else {
            this.log.debug(`Event "${name}" is not used`);
        }
    }

    /**
     * @param {string} deviceId - serial number of the API
     * @returns {string} id usable in ioBroker
     */
    toObjectId(deviceId) {
        return String(deviceId).replace(/[^a-zA-Z0-9_-]/g, '_');
    }

    /**
     * @param {string} deviceId - serial number of the API
     * @returns {{objectId: string, appliance: Appliance}} the known or a new appliance
     */
    getAppliance(deviceId) {
        const objectId = this.toObjectId(deviceId);
        let appliance = this.appliances.get(objectId);
        if (!appliance) {
            appliance = { id: deviceId, programsRequested: false, controls: new Set(), pending: new Map() };
            this.appliances.set(objectId, appliance);
        }
        return { objectId, appliance };
    }

    /**
     * Creates or updates an object if its definition changed since the start
     *
     * @param {string} id - object id
     * @param {any} definition - object
     */
    async ensureObject(id, definition) {
        // the API only names the current value of a code, so the list grows with every new value
        const known = this.codeLists.get(id);
        if (known || definition.common?.states) {
            const states = { ...known, ...definition.common.states };
            this.codeLists.set(id, states);
            definition.common.states = states;
        }
        const signature = JSON.stringify(definition);
        if (this.knownObjects.get(id) === signature) {
            return;
        }
        // names the user changed are kept
        const keepName = !(await this.hasIncompleteName(id, definition.common?.name));
        await this.extendObjectAsync(id, definition, keepName ? { preserve: { common: ['name'] } } : {});
        this.knownObjects.set(id, signature);
    }

    /**
     * @param {string} id - object id
     * @param {any} name - name the adapter wants to set
     * @returns {Promise<boolean>} true if the object still has the adapter's own name without all languages
     */
    async hasIncompleteName(id, name) {
        if (this.knownObjects.has(id) || !name || typeof name !== 'object') {
            return false;
        }
        const current = /** @type {any} */ ((await this.getObjectAsync(id))?.common?.name);
        return !!current && typeof current === 'object' && current.en === name.en && !current['zh-cn'];
    }

    /**
     * Writes states of an appliance, creating the objects on the way
     *
     * @param {string} objectId - id of the appliance
     * @param {import('./lib/mapping').StateDefinition[]} definitions - states with values
     * @param {boolean} [withValues] - false only creates the objects
     */
    async writeStates(objectId, definitions, withValues = true) {
        for (const definition of definitions) {
            const id = `${objectId}.${definition.id}`;
            const empty = definition.value === null || definition.value === '';
            if (definition.optional && empty && !this.knownObjects.has(id)) {
                if (this.absentObjects.has(id)) {
                    continue;
                }
                if (!(await this.getObjectAsync(id))) {
                    this.absentObjects.add(id);
                    continue;
                }
            }
            const channel = definition.id.split('.')[0];
            await this.ensureObject(`${objectId}.${channel}`, {
                type: 'channel',
                common: { name: mapping.CHANNELS[channel] },
                native: {},
            });
            await this.ensureObject(id, { type: 'state', common: definition.common, native: {} });
            if (channel === 'control') {
                const key = definition.id.slice('control.'.length);
                if (mapping.DERIVED_CONTROLS.includes(key)) {
                    this.appliances.get(objectId)?.controls.add(key);
                }
            }
            if (withValues) {
                await this.setStateChangedAsync(id, definition.value, true);
            }
        }
    }

    /**
     * @param {string} deviceId - serial number of the API
     * @param {any} data - {ident, state}
     */
    async updateAppliance(deviceId, data) {
        const { objectId, appliance } = this.getAppliance(deviceId);
        const first = !appliance.data;
        appliance.data = data;
        const { name, states } = mapping.deviceStates(data);
        await this.ensureObject(objectId, {
            type: 'device',
            common: { name, statusStates: { onlineId: `${this.namespace}.${objectId}.info.reachable` } },
            native: { deviceId },
        });
        await this.writeStates(objectId, states);
        if (first) {
            this.log.info(`Appliance found: ${name} (${data?.ident?.deviceIdentLabel?.techType || 'unknown model'})`);
            // Miele only lists what is possible right now, states created earlier have to be kept up to date too
            for (const key of mapping.DERIVED_CONTROLS) {
                if (await this.getObjectAsync(`${objectId}.control.${key}`)) {
                    appliance.controls.add(key);
                }
            }
            await this.writeStates(objectId, mapping.commonControlStates(), false);
            await this.setStateChangedAsync(`${objectId}.control.lastResult`, '', true);
            if (appliance.actions) {
                await this.updateActions(deviceId, appliance.actions);
            }
        }
        await this.updateControlValues(objectId, appliance);

        const status = data?.state?.status?.value_raw;
        if (status === STATUS.OFF || status === STATUS.NOT_CONNECTED) {
            appliance.programsRequested = false;
        } else {
            await this.loadPrograms(objectId, appliance);
        }
    }

    /**
     * @param {string} deviceId - serial number of the API
     * @param {any} actions - accepted actions
     */
    async updateActions(deviceId, actions) {
        const { objectId, appliance } = this.getAppliance(deviceId);
        appliance.actions = actions;
        if (!appliance.data) {
            // the appliance itself has not been described yet
            return;
        }
        await this.writeStates(objectId, mapping.controlStates(actions), false);
        if (actions?.programId?.length) {
            await this.writeStates(objectId, mapping.programControlStates(), false);
        }
        await this.setStateChangedAsync(`${objectId}.control.availableActions`, JSON.stringify(actions), true);
        await this.updateControlValues(objectId, appliance);
        await this.loadPrograms(objectId, appliance);
    }

    /**
     * Sets the writable states to what the appliance currently does
     *
     * @param {string} objectId - id of the appliance
     * @param {Appliance} appliance - appliance
     */
    async updateControlValues(objectId, appliance) {
        for (const key of appliance.controls) {
            const value = mapping.controlValue(key, appliance.data?.state);
            if (value === undefined) {
                continue;
            }
            const pending = appliance.pending.get(key);
            if (pending) {
                if (value !== pending.value && Date.now() < pending.until) {
                    continue;
                }
                appliance.pending.delete(key);
            }
            await this.setStateChangedAsync(`${objectId}.control.${key}`, value, true);
        }
    }

    /**
     * Asks for the programs once an appliance is switched on, asking while it is off may wake it up
     *
     * @param {string} objectId - id of the appliance
     * @param {Appliance} appliance - appliance
     */
    async loadPrograms(objectId, appliance) {
        const status = appliance.data?.state?.status?.value_raw;
        const ready = status === STATUS.ON || status === STATUS.PROGRAMMED;
        if (!ready || appliance.programsRequested || !appliance.actions?.programId) {
            return;
        }
        appliance.programsRequested = true;
        try {
            const programs = await /** @type {MieleApi} */ (this.api).getPrograms(appliance.id);
            if (programs.length) {
                await this.writeStates(objectId, [mapping.programState(programs)], false);
            }
        } catch (error) {
            this.log.debug(`No program list for ${objectId}: ${describeError(error).kind}`);
        }
    }

    /**
     * Sends a command
     *
     * @param {string} id - state id
     * @param {ioBroker.State | null | undefined} state - written state
     */
    async onStateChange(id, state) {
        if (!state || state.ack || !this.api) {
            return;
        }
        const match = /^([^.]+)\.control\.([^.]+)$/.exec(id.slice(this.namespace.length + 1));
        const appliance = match && this.appliances.get(match[1]);
        if (!match || !appliance) {
            this.log.warn(`${id} cannot be written, the appliance is not known (yet)`);
            return;
        }
        const [, objectId, key] = match;
        const name = appliance.data?.ident?.deviceName || appliance.data?.ident?.type?.value_localized || objectId;
        let result = 'OK';
        try {
            const command = mapping.toCommand(key, state.val);
            if (command) {
                if (command.target === 'programs') {
                    await this.api.startProgram(appliance.id, command.body);
                } else {
                    await this.api.sendAction(appliance.id, command.body);
                }
                this.log.info(`${name}: command "${key}" sent (${JSON.stringify(command.body)})`);
            }
            const wanted = command && mapping.controlValue(key, appliance.data?.state);
            if (wanted !== undefined && wanted !== null) {
                // the value as the appliance state will report it once the command has been carried out
                const value =
                    typeof wanted === 'boolean'
                        ? !!state.val && state.val !== 'false'
                        : typeof wanted === 'number'
                          ? Number(state.val)
                          : state.val;
                appliance.pending.set(key, { value, until: Date.now() + COMMAND_SETTLE_TIME });
            }
            await this.setState(id, state.val, true);
        } catch (error) {
            const { kind, detail } = describeError(error);
            result = detail ? `${kind} [${detail}]` : kind;
            this.log.warn(`${name}: command "${key}" with value "${state.val}" failed. Cause: ${result}`);
            // show the real situation again
            const current = mapping.controlValue(key, appliance.data?.state);
            if (current !== undefined) {
                await this.setState(id, current, true);
            }
        }
        await this.setState(`${objectId}.control.lastResult`, `${key}: ${result}`, true);
    }

    /**
     * Handles the settings page and the redirect after the login
     *
     * @param {ioBroker.Message} message - message of the settings page or of admin
     */
    async onMessage(message) {
        if (!message?.callback) {
            return;
        }
        const reply = (/** @type {any} */ answer) =>
            this.sendTo(message.from, message.command, answer, message.callback);
        const data = /** @type {any} */ (message.message) || {};
        try {
            if (message.command === 'getStatus') {
                reply(this.loginStatus());
            } else if (message.command === 'importClientId') {
                // the client secret is protected by ioBroker and cannot be read by another adapter
                const old = await this.getForeignObjectAsync(OLD_ADAPTER);
                const clientId = old?.native?.Client_ID;
                reply(clientId ? { native: { clientId } } : { error: this.text('noOldAdapter') });
            } else if (!this.auth) {
                reply({ error: this.text('credentials') });
            } else if (message.command === 'getLoginUrl') {
                const redirect = data.manual ? MANUAL_REDIRECT : this.callbackUrl(data._origin);
                reply({ openUrl: await this.auth.createLoginUrl(redirect), window: '_blank' });
            } else if (message.command === 'completeLogin') {
                await this.auth.completeLogin(data.response);
                this.afterLogin();
                reply({ result: 'ok' });
            } else if (message.command === 'oauth2Callback') {
                // sent by admin when Miele redirects the browser to /oauth2_callbacks/<instance>/
                await this.auth.completeCallback(data);
                this.afterLogin();
                reply({ result: this.text('loginDone') });
            } else {
                reply({ error: `Unknown command ${message.command}` });
            }
        } catch (error) {
            const { kind, detail } = describeError(error);
            const text = detail ? `${kind}: ${detail}` : kind;
            this.log.warn(`Login: ${text}`);
            reply({ error: text });
        }
    }

    /**
     * @param {unknown} origin - address of admin as seen by the browser
     * @returns {string} address admin forwards to this instance
     */
    callbackUrl(origin) {
        if (typeof origin !== 'string' || !/^https?:\/\/[^\s?#]+$/.test(origin)) {
            throw new Error('The address of the admin page is unknown, please use the manual login');
        }
        return `${origin.replace(/\/+$/, '')}/oauth2_callbacks/${this.namespace}/`;
    }

    /** Starts receiving events with the new login */
    afterLogin() {
        this.log.info('Signed in at Miele.');
        this.startStream();
    }

    /** @returns {{text: string, style: object}} login state for the settings page */
    loginStatus() {
        const expires = this.auth?.tokens?.expiresAt;
        if (!expires) {
            return { text: this.text(this.auth ? 'notSignedIn' : 'credentials'), style: { color: '#c62828' } };
        }
        const date = new Date(expires).toLocaleDateString(this.systemLanguage === 'de' ? 'de-CH' : 'en-GB');
        return { text: `${this.text('signedIn')} ${date}. ${this.text('renewed')}`, style: { color: '#2e7d32' } };
    }

    /**
     * @param {() => void} callback - Callback function
     */
    async onUnload(callback) {
        try {
            this.unloading = true;
            this.stream?.stop();
            // the login is kept, so that a restart does not need a new one
            this.auth?.stop();
            await this.setState('info.connection', false, true);
        } catch (error) {
            this.log.error(`Error during unloading: ${error.message}`);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     * @param {{baseUrl?: string, endpoints?: any, timing?: any}} [overrides] - other servers and durations for tests
     */
    module.exports = (options, overrides) => new MieleCloud(options, overrides);
} else {
    // otherwise start the instance directly
    new MieleCloud();
}
