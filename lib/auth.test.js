'use strict';

const assert = require('node:assert/strict');
const { TokenManager, LoginRequiredError, selectProvider, parseAuthResponse } = require('./auth');
const { startServer, until } = require('../test/helpers/mieleServer');

const silent = { error() {}, warn() {}, info() {}, debug() {} };
const timers = { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: timer => clearTimeout(timer) };

describe('login', () => {
    it('selects the provider by country unless one is set', () => {
        assert.equal(selectProvider('auto', 'ch'), 'legacy');
        assert.equal(selectProvider('auto', 'DE'), 'domestic');
        assert.equal(selectProvider('legacy', 'de'), 'legacy');
        assert.equal(selectProvider('domestic', 'ch'), 'domestic');
    });

    it('reads the code from an address or takes it as it is', () => {
        assert.deepEqual(parseAuthResponse(' http://localhost/?code=abc%2B1&state=s1 '), {
            code: 'abc+1',
            state: 's1',
        });
        assert.deepEqual(parseAuthResponse('CH_abc123'), { code: 'CH_abc123', state: null });
        assert.throws(() => parseAuthResponse(''), /Nothing/);
        assert.throws(() => parseAuthResponse('http://localhost/?foo=1'), /no "code"/);
        assert.throws(() => parseAuthResponse('http://localhost/?error=access_denied'), /access_denied/);
    });

    describe('tokens', function () {
        this.timeout(10_000);
        let server;
        let stored;
        let manager;
        let loginRequired;
        const create = (extra = {}) =>
            new TokenManager({
                provider: 'legacy',
                clientId: 'client',
                clientSecret: 'secret',
                endpoints: server.endpoints,
                storage: {
                    load: async () => stored,
                    save: async data => {
                        stored = JSON.parse(JSON.stringify(data));
                    },
                },
                timers,
                log: silent,
                onLoginRequired: () => (loginRequired = true),
                ...extra,
            });

        beforeEach(async () => {
            server = await startServer();
            stored = null;
            loginRequired = false;
            manager = create();
        });

        afterEach(async () => {
            manager.stop();
            await server.close();
        });

        it('accepts a redirect only for the login it started', async () => {
            const redirect = 'http://admin:8081/oauth2_callbacks/miele-cloud.0/';
            await assert.rejects(manager.completeCallback({ code: 'good-code', state: 'x' }), /no current login/);
            const url = new URL(await manager.createLoginUrl(redirect));
            assert.equal(url.searchParams.get('redirect_uri'), redirect);
            const state = url.searchParams.get('state');
            await assert.rejects(manager.completeCallback({ code: 'good-code', state: 'other' }), /no current/);
            await assert.rejects(manager.completeCallback({ code: 'good-code' }), /no current/);
            await assert.rejects(manager.completeCallback({ error: 'access_denied', state }), /access_denied/);
            await manager.completeCallback({ code: 'good%2Dcode', state });
            assert.equal(server.log.tokenRequests.at(-1).redirect_uri, redirect);
            assert.equal(server.log.tokenRequests.at(-1).code, 'good-code');
            // every answer works only once
            await assert.rejects(manager.completeCallback({ code: 'good-code', state }), /no current/);
        });

        it('gives up a login that was not finished in time', async () => {
            const state = new URL(await manager.createLoginUrl()).searchParams.get('state');
            manager.pending.createdAt -= 31 * 60_000;
            await assert.rejects(manager.completeCallback({ code: 'good-code', state }), /no current/);
        });

        it('rejects the address of an older attempt', async () => {
            await manager.createLoginUrl();
            await assert.rejects(manager.completeLogin('http://localhost/?code=good-code&state=old'), /older/);
        });

        it('exchanges the code, refreshes and stores the rotated refresh token', async () => {
            await manager.completeLogin('good-code');
            assert.equal(await manager.getAccessToken(), 'access-1');
            await Promise.all([manager.refresh(), manager.refresh()]);
            assert.equal(server.log.tokenRequests.length, 2, 'parallel refreshes share one request');
            assert.equal(server.log.tokenRequests[1].refresh_token, 'refresh-1');
            assert.equal(stored.tokens.refreshToken, 'refresh-2');
        });

        it('refreshes an expired token before using it', async () => {
            await manager.completeLogin('good-code');
            manager.tokens.expiresAt = Date.now();
            assert.equal(await manager.getAccessToken(), 'access-2');
        });

        it('refreshes by itself before the token expires', async () => {
            await server.close();
            server = await startServer({ expiresIn: 4 });
            manager = create();
            await manager.completeLogin('good-code');
            await until(() => server.log.tokenRequests.length >= 2, 'automatic refresh', 6000);
        });

        it('ignores a login of another application', async () => {
            await manager.completeLogin('good-code');
            const other = create({ clientId: 'another' });
            assert.equal(await other.init(), false);
            other.stop();
        });

        it('keeps a still valid token if Miele rejects a refresh', async () => {
            await manager.completeLogin('good-code');
            server.rejectRefresh = true;
            await assert.rejects(manager.refresh());
            assert.equal(loginRequired, false);
            assert.equal(await manager.getAccessToken(), 'access-1');
        });

        // lets the next attempt through without waiting
        const later = () => (manager.lastAttempt = 0);

        it('asks for a new login only after repeated rejections', async () => {
            await manager.completeLogin('good-code');
            server.rejectRefresh = true;
            for (let i = 0; i < 2; i++) {
                later();
                await assert.rejects(manager.refresh(true));
                assert.equal(loginRequired, false);
                assert.equal(stored.tokens.refreshToken, 'refresh-1');
            }
            later();
            await assert.rejects(manager.refresh(true), LoginRequiredError);
            assert.equal(loginRequired, true);
            assert.equal(stored.tokens, null);
            await assert.rejects(manager.getAccessToken(), LoginRequiredError);
        });

        it('keeps a still valid token if only the refresh is rejected', async () => {
            await manager.completeLogin('good-code');
            server.rejectRefresh = true;
            for (let i = 0; i < 5; i++) {
                later();
                await assert.rejects(manager.refresh());
            }
            assert.equal(loginRequired, false);
            assert.equal(stored.tokens.refreshToken, 'refresh-1');
        });

        it('does not send one refresh after the other', async () => {
            await manager.completeLogin('good-code');
            await manager.refresh(true);
            await assert.rejects(manager.refresh(true), /Waiting/);
            await assert.rejects(manager.refresh(true), /Waiting/);
            assert.equal(server.log.tokenRequests.length, 2);
        });

        it('asks only every few minutes and warns once while Miele is unavailable', async () => {
            const warnings = [];
            manager = create({ log: { ...silent, warn: text => warnings.push(text) } });
            await manager.completeLogin('good-code');
            manager.tokens.expiresAt = Date.now();
            server.unavailable = true;
            for (let i = 0; i < 3; i++) {
                await assert.rejects(manager.getAccessToken(), /HTTP 503/);
            }
            assert.equal(server.log.tokenRequests.length, 2);
            later();
            await assert.rejects(manager.getAccessToken(), /HTTP 503/);
            assert.equal(server.log.tokenRequests.length, 3);
            assert.equal(warnings.length, 1);
            server.unavailable = false;
            later();
            assert.equal(await manager.getAccessToken(), 'access-2');
            assert.equal(manager.lastError, null);
        });

        it('reports a login that cannot be renewed', async () => {
            await manager.completeLogin('good-code');
            manager.tokens.refreshToken = '';
            manager.tokens.expiresAt = Date.now();
            await assert.rejects(manager.getAccessToken(), LoginRequiredError);
            assert.equal(loginRequired, true);
        });

        it('keeps the login if the server is only unavailable', async () => {
            await manager.completeLogin('good-code');
            await server.close();
            await assert.rejects(manager.refresh());
            assert.equal(stored.tokens.refreshToken, 'refresh-1');
            assert.equal(loginRequired, false);
        });
    });
});
