'use strict';

// Imitation of the Miele API for the tests: token endpoint, event stream, actions and programs.
// All appliance data is invented.

const http = require('node:http');

const code = (raw, text) => ({ value_raw: raw, value_localized: text });
const temperature = raw => ({ value_raw: raw, value_localized: raw === -32768 ? null : raw / 100, unit: 'Celsius' });

function appliance(type, typeText, model, serial, state) {
    return {
        ident: {
            type: code(type, typeText),
            deviceName: '',
            deviceIdentLabel: { fabNumber: serial, techType: model, matNumber: '00000000' },
            xkmIdentLabel: { techType: 'EK-TEST', releaseVersion: '01.00' },
        },
        state: {
            ProgramID: code(0, ''),
            status: code(5, 'In use'),
            programType: code(0, ''),
            programPhase: code(0, ''),
            remainingTime: [0, 0],
            startTime: [0, 0],
            elapsedTime: [0, 0],
            targetTemperature: [temperature(-32768), temperature(-32768), temperature(-32768)],
            temperature: [temperature(-32768), temperature(-32768), temperature(-32768)],
            signalInfo: false,
            signalFailure: false,
            signalDoor: false,
            remoteEnable: { fullRemoteControl: true, smartGrid: false, mobileStart: false },
            ambientLight: null,
            light: null,
            ecoFeedback: null,
            plateStep: [],
            batteryLevel: null,
            ...state,
        },
    };
}

const devices = () => ({
    '000000000001': appliance(20, 'Freezer', 'FN TEST', '000000000001', {
        targetTemperature: [temperature(-1800), temperature(-32768), temperature(-32768)],
        temperature: [temperature(-1807), temperature(-32768), temperature(-32768)],
    }),
    '000000000002': appliance(7, 'Dishwasher', 'G TEST', '000000000002', {
        status: code(1, 'Off'),
        light: 0,
    }),
});

const actions = () => ({
    '000000000001': {
        processAction: [4],
        light: [],
        startTime: [],
        targetTemperature: [{ zone: 1, min: -26, max: -16 }],
        deviceName: true,
        powerOn: false,
        powerOff: false,
    },
    '000000000002': { processAction: [], light: [], targetTemperature: [], powerOn: true, powerOff: false },
});

/**
 * @param {{expiresIn?: number}} [options] - lifetime of the access tokens in seconds
 */
async function startServer(options = {}) {
    const log = { commands: [], tokenRequests: [], eventRequests: 0, programRequests: 0 };
    const streams = new Set();
    let tokenNumber = 0;
    const server = {
        devices: devices(),
        actions: actions(),
        programs: [{ programId: 6, program: 'ECO' }],
        rejectCommands: false,
        rejectRefresh: false,
        unavailable: false,
        log,
        send(name, data) {
            for (const res of streams) {
                res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
            }
        },
        drop() {
            for (const res of streams) {
                res.socket.destroy();
            }
        },
    };
    const httpServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', () => {
            const url = new URL(req.url, 'http://localhost');
            const json = (status, data) => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(data === undefined ? '' : JSON.stringify(data));
            };
            if (url.pathname === '/token') {
                const form = Object.fromEntries(new URLSearchParams(body));
                log.tokenRequests.push(form);
                if (server.unavailable) {
                    return json(503, { message: 'Service Temporarily Unavailable' });
                }
                if (form.grant_type === 'refresh_token' && server.rejectRefresh) {
                    return json(400, { error: 'invalid_grant' });
                }
                if (form.grant_type === 'authorization_code' && form.code !== 'good-code') {
                    return json(400, { error_description: 'unknown code' });
                }
                tokenNumber++;
                return json(200, {
                    access_token: `access-${tokenNumber}`,
                    refresh_token: `refresh-${tokenNumber}`,
                    token_type: 'Bearer',
                    expires_in: options.expiresIn || 3600,
                });
            }
            if (req.headers.authorization !== `Bearer access-${tokenNumber}`) {
                return json(401, { message: 'Unauthorized' });
            }
            if (url.pathname === '/v1/devices/all/events') {
                log.eventRequests++;
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                streams.add(res);
                const ping = setInterval(() => res.write('event: ping\ndata: ping\n\n'), 100);
                res.on('close', () => {
                    clearInterval(ping);
                    streams.delete(res);
                });
                res.write(`event: devices\ndata: ${JSON.stringify(server.devices)}\n\n`);
                res.write(`event: actions\ndata: ${JSON.stringify(server.actions)}\n\n`);
                return;
            }
            const match = /^\/v1\/devices\/(\w+)\/(actions|programs)$/.exec(url.pathname);
            if (match && req.method === 'PUT') {
                if (server.rejectCommands) {
                    return json(400, { message: 'Command not possible right now' });
                }
                log.commands.push({ device: match[1], target: match[2], body: JSON.parse(body) });
                res.writeHead(204);
                return res.end();
            }
            if (match && match[2] === 'programs') {
                log.programRequests++;
                return json(200, server.programs);
            }
            return json(404, { message: 'Not found' });
        });
    });
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${httpServer.address().port}`;
    server.baseUrl = `${base}/v1`;
    server.endpoints = { authUrl: `${base}/login`, tokenUrl: `${base}/token`, scope: '' };
    server.close = () =>
        new Promise(resolve => {
            httpServer.closeAllConnections();
            httpServer.close(() => resolve());
        });
    return server;
}

/**
 * Waits until a condition is true
 *
 * @param {() => unknown} condition - checked repeatedly
 * @param {string} what - description for the failure
 */
async function until(condition, what, timeout = 5000) {
    const end = Date.now() + timeout;
    for (;;) {
        if (await condition()) {
            return;
        }
        if (Date.now() > end) {
            throw new Error(`Timeout waiting for ${what}`);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

module.exports = { startServer, devices, actions, until };
