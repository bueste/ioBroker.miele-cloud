'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { EventStream, SseParser, formatDuration } = require('./eventStream');
const { HttpError, describeError } = require('./errors');
const { toHttpError } = require('./api');
const { until } = require('../test/helpers/mieleServer');

const timers = { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: timer => clearTimeout(timer) };

describe('event parser', () => {
    it('joins pieces, handles CRLF, comments and several data lines', () => {
        const events = [];
        const parser = new SseParser((name, data) => events.push([name, data]));
        for (const chunk of ['event: dev', 'ices\r\ndata: {"a":', '1}\r\n\r\n: comment\n', 'data: x\ndata: y\n\n']) {
            parser.push(chunk);
        }
        assert.deepEqual(events, [
            ['devices', '{"a":1}'],
            ['message', 'x\ny'],
        ]);
    });
});

describe('causes in the log', () => {
    it('names the cause behind a wrapped error', () => {
        const error = new TypeError('fetch failed', {
            cause: Object.assign(new Error('getaddrinfo ENOTFOUND example'), { code: 'ENOTFOUND' }),
        });
        assert.match(describeError(error).kind, /could not be resolved/);
        assert.match(
            describeError(new TypeError('terminated', { cause: new Error('other side closed') })).kind,
            /closed by the remote side/,
        );
        assert.equal(describeError(new HttpError(429, 'slow down')).kind, 'HTTP 429, too many requests (rate limit)');
        assert.equal(formatDuration(3_900_000), '1 h 5 min');
    });
});

describe('event stream', function () {
    this.timeout(10_000);
    let server;
    let stream;
    let requests;
    let behaviour;
    let events;
    let connections;
    let messages;
    let unauthorized;

    beforeEach(async () => {
        requests = [];
        events = [];
        connections = [];
        messages = [];
        unauthorized = 0;
        server = http.createServer((req, res) => {
            requests.push(Date.now());
            behaviour(requests.length, res);
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const log = level => text => messages.push({ level, text });
        stream = new EventStream({
            open: async signal => {
                const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { signal });
                if (!response.ok) {
                    throw await toHttpError(response);
                }
                return response;
            },
            onEvent: (name, data) => events.push([name, data]),
            onConnection: connected => connections.push(connected),
            onUnauthorized: async () => {
                unauthorized++;
            },
            timers,
            log: { error: log('error'), warn: log('warn'), info: log('info'), debug: log('debug') },
            timing: { idle: 300, first: 30, max: 120, limit: 200, stable: 60_000 },
        });
    });

    afterEach(async () => {
        stream.stop();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    const open = (res, ping = true) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: devices\ndata: {"n":1}\n\nevent: ping\ndata: ping\n\n');
        if (ping) {
            const timer = setInterval(() => res.write('event: ping\ndata: ping\n\n'), 50);
            res.on('close', () => clearInterval(timer));
        }
    };
    const warnings = () => messages.filter(m => m.level === 'warn').map(m => m.text);

    it('delivers events without pings', async () => {
        behaviour = (n, res) => open(res);
        stream.start();
        await until(() => events.length === 1, 'event');
        assert.deepEqual(events, [['devices', { n: 1 }]]);
        assert.deepEqual(connections, [true]);
    });

    it('reconnects when the server drops the connection', async () => {
        behaviour = (n, res) => {
            open(res);
            if (n === 1) {
                setTimeout(() => res.socket.destroy(), 100);
            }
        };
        stream.start();
        await until(() => connections.length === 3, 'reconnect');
        assert.deepEqual(connections, [true, false, true]);
        assert.equal(warnings().length, 1);
        assert.match(warnings()[0], /closed by the remote side/);
    });

    it('reconnects when the server ends the stream', async () => {
        behaviour = (n, res) => {
            open(res);
            if (n === 1) {
                setTimeout(() => res.end(), 100);
            }
        };
        stream.start();
        await until(() => connections.length === 3, 'reconnect');
        assert.match(warnings()[0], /Miele ended the event stream/);
    });

    it('reconnects when nothing arrives any more', async () => {
        behaviour = (n, res) => open(res, n > 1);
        stream.start();
        await until(() => connections.length === 3, 'reconnect');
        assert.match(warnings()[0], /no data and no ping/);
    });

    it('waits longer after every failure and warns once per cause', async () => {
        behaviour = (n, res) => {
            if (n <= 4) {
                res.writeHead(500);
                res.end('broken');
            } else {
                open(res);
            }
        };
        stream.start();
        await until(() => connections.at(-1) === true, 'connection');
        assert.equal(requests.length, 5);
        assert.ok(requests[3] - requests[2] > requests[1] - requests[0]);
        assert.equal(warnings().length, 1);
    });

    it('slows down when the request limit is reached', async () => {
        behaviour = (n, res) => {
            if (n === 1) {
                res.writeHead(503);
                res.end();
            } else {
                open(res);
            }
        };
        stream.start();
        await until(() => requests.length === 2, 'second request');
        assert.ok(requests[1] - requests[0] >= 190);
    });

    it('renews the token after status 401', async () => {
        behaviour = (n, res) => {
            if (n === 1) {
                res.writeHead(401);
                res.end();
            } else {
                open(res);
            }
        };
        stream.start();
        await until(() => connections.at(-1) === true, 'connection');
        assert.equal(unauthorized, 1);
    });

    it('stays quiet after stop', async () => {
        behaviour = (n, res) => open(res);
        stream.start();
        await until(() => connections.length === 1, 'connection');
        stream.stop();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(requests.length, 1);
        assert.deepEqual(connections, [true]);
        assert.equal(warnings().length, 0);
    });
});
