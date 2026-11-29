'use strict';

const { HttpError, describeError } = require('./errors');
const { LoginRequiredError } = require('./auth');

// the API sends a ping at the latest every 20 seconds
const IDLE_TIMEOUT = 70_000;
const FIRST_DELAY = 2_000;
const MAX_DELAY = 60_000;
const LIMIT_DELAY = 60_000;
const LIMIT_MAX_DELAY = 600_000;
// a connection that lasted this long resets the waiting time
const STABLE_AFTER = 60_000;

/**
 * @param {number} ms - duration in milliseconds
 * @returns {string} duration as text
 */
function formatDuration(ms) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) {
        return `${seconds} s`;
    }
    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
    }
    return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

/** Splits a server-sent event stream into events */
class SseParser {
    /**
     * @param {(name: string, data: string) => void} onEvent - called for every complete event
     */
    constructor(onEvent) {
        this.onEvent = onEvent;
        this.buffer = '';
        this.name = '';
        /** @type {string[]} */
        this.data = [];
    }

    /**
     * @param {string} chunk - next piece of the stream
     */
    push(chunk) {
        this.buffer += chunk;
        let end;
        while ((end = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, end).replace(/\r$/, '');
            this.buffer = this.buffer.slice(end + 1);
            if (line === '') {
                if (this.name || this.data.length) {
                    this.onEvent(this.name || 'message', this.data.join('\n'));
                }
                this.name = '';
                this.data = [];
            } else if (!line.startsWith(':')) {
                const colon = line.indexOf(':');
                const field = colon < 0 ? line : line.slice(0, colon);
                const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
                if (field === 'event') {
                    this.name = value;
                } else if (field === 'data') {
                    this.data.push(value);
                }
            }
        }
    }
}

/**
 * Keeps the event stream open: reconnects after every interruption, watches for silence and logs the cause
 */
class EventStream {
    /**
     * @param {object} options - settings
     * @param {(signal: AbortSignal) => Promise<Response>} options.open - opens the stream
     * @param {(name: string, data: any) => void} options.onEvent - receives parsed events
     * @param {(connected: boolean) => void} options.onConnection - reports the connection state
     * @param {() => Promise<void>} options.onUnauthorized - called after a rejected token
     * @param {{setTimeout: Function, clearTimeout: Function}} options.timers - timers bound to the adapter
     * @param {ioBroker.Logger} options.log - logger
     * @param {{idle?: number, first?: number, max?: number, limit?: number, stable?: number}} [options.timing] - durations
     */
    constructor(options) {
        this.options = options;
        this.timing = {
            idle: IDLE_TIMEOUT,
            first: FIRST_DELAY,
            max: MAX_DELAY,
            limit: LIMIT_DELAY,
            stable: STABLE_AFTER,
            ...options.timing,
        };
        this.stopped = true;
        /** @type {AbortController | null} */
        this.controller = null;
        /** @type {any} */
        this.waitTimer = null;
        /** @type {(() => void) | null} */
        this.wake = null;
        /** @type {{since: number, cause: string, last: string} | null} */
        this.outage = null;
        this.attempt = 0;
    }

    /** Starts the connection loop */
    start() {
        if (!this.stopped) {
            return;
        }
        this.stopped = false;
        this.run().catch(error => this.options.log.error(`Event stream stopped: ${error.stack || error}`));
    }

    /** Closes the stream and ends the loop */
    stop() {
        this.stopped = true;
        this.options.timers.clearTimeout(this.waitTimer);
        this.controller?.abort();
        this.wake?.();
    }

    /** Connects again and again until stopped */
    async run() {
        while (!this.stopped) {
            const started = Date.now();
            let connectedAt = 0;
            let lastData = 0;
            let silent = false;
            /** @type {unknown} */
            let failure = null;
            /** @type {any} */
            let idleTimer = null;
            const controller = new AbortController();
            this.controller = controller;
            const watch = () => {
                this.options.timers.clearTimeout(idleTimer);
                idleTimer = this.options.timers.setTimeout(() => {
                    silent = true;
                    controller.abort();
                }, this.timing.idle);
            };
            try {
                watch();
                const response = await this.options.open(controller.signal);
                if (!response.body) {
                    throw new Error('The answer has no content');
                }
                connectedAt = lastData = Date.now();
                this.reportConnected();
                const parser = new SseParser((name, data) => this.dispatch(name, data));
                const decoder = new TextDecoder();
                for await (const chunk of response.body) {
                    lastData = Date.now();
                    watch();
                    parser.push(decoder.decode(chunk, { stream: true }));
                }
            } catch (error) {
                failure = error;
            } finally {
                this.options.timers.clearTimeout(idleTimer);
                controller.abort();
            }
            if (this.stopped) {
                break;
            }
            if (failure instanceof LoginRequiredError) {
                this.options.onConnection(false);
                this.stopped = true;
                break;
            }

            let reason;
            if (silent) {
                const since = formatDuration(Date.now() - (lastData || started));
                reason = { kind: `no data and no ping for ${since}`, detail: '' };
            } else if (failure) {
                reason = describeError(failure);
            } else {
                reason = { kind: 'Miele ended the event stream', detail: '' };
            }
            this.reportDisconnected(reason, connectedAt, lastData);

            if (connectedAt && Date.now() - connectedAt >= this.timing.stable) {
                this.attempt = 0;
            }
            const status = failure instanceof HttpError ? failure.status : 0;
            if (status === 401) {
                try {
                    await this.options.onUnauthorized();
                } catch (error) {
                    if (error instanceof LoginRequiredError) {
                        this.stopped = true;
                        break;
                    }
                }
            }
            await this.wait(this.nextDelay(status));
        }
    }

    /**
     * @param {number} status - HTTP status of the failed attempt, 0 for other errors
     * @returns {number} waiting time before the next attempt
     */
    nextDelay(status) {
        const limited = status === 429 || status === 503;
        const base = limited ? this.timing.limit : this.timing.first;
        const max = limited ? Math.max(LIMIT_MAX_DELAY, this.timing.limit) : this.timing.max;
        const delay = Math.min(base * 2 ** this.attempt, max);
        this.attempt++;
        // spread the reconnects of many installations
        return Math.round(delay * (1 + Math.random() * 0.2));
    }

    /**
     * @param {number} ms - duration to wait, ends early on stop
     * @returns {Promise<void>}
     */
    wait(ms) {
        return new Promise(resolve => {
            if (this.stopped) {
                resolve();
                return;
            }
            this.wake = resolve;
            this.waitTimer = this.options.timers.setTimeout(resolve, ms);
        });
    }

    /**
     * @param {string} name - event name
     * @param {string} data - raw data of the event
     */
    dispatch(name, data) {
        if (name === 'ping') {
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(data);
        } catch {
            this.options.log.warn(`Event "${name}" could not be read: ${data.slice(0, 200)}`);
            return;
        }
        this.options.onEvent(name, parsed);
    }

    /** Logs the established connection and, after an outage, its duration and cause */
    reportConnected() {
        if (this.outage) {
            this.options.log.info(
                `Connected to Miele again after ${formatDuration(Date.now() - this.outage.since)}. Cause of the interruption: ${this.outage.cause}.`,
            );
            this.outage = null;
        } else {
            this.options.log.info('Connected to Miele, receiving events.');
        }
        this.options.onConnection(true);
    }

    /**
     * Logs one warning per outage and another one if the cause changes
     *
     * @param {{kind: string, detail: string}} reason - cause of the interruption
     * @param {number} connectedAt - start of the lost connection, 0 if it never was established
     * @param {number} lastData - time of the last received data
     */
    reportDisconnected({ kind, detail }, connectedAt, lastData) {
        const text = detail ? `${kind} [${detail}]` : kind;
        if (!this.outage) {
            const duration = connectedAt
                ? `lost after ${formatDuration(Date.now() - connectedAt)} (last data ${formatDuration(Date.now() - lastData)} ago)`
                : 'failed';
            this.options.log.warn(`Connection to Miele ${duration}. Cause: ${text}. Reconnecting automatically.`);
            this.outage = { since: Date.now(), cause: text, last: kind };
        } else {
            // a new connection that broke again belongs to a new line in the log, repeated failures do not
            const level = kind === this.outage.last ? 'debug' : 'warn';
            this.options.log[level](
                `Still no connection to Miele after ${formatDuration(Date.now() - this.outage.since)}. Cause: ${text}.`,
            );
            this.outage.last = kind;
        }
        this.options.onConnection(false);
    }
}

module.exports = { EventStream, SseParser, formatDuration };
