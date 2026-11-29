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
                redirectUri: 'http://localhost',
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

        it('asks for a new login once the stored login is useless', async () => {
            await manager.completeLogin('good-code');
            server.rejectRefresh = true;
            await assert.rejects(manager.refresh(true), LoginRequiredError);
            assert.equal(loginRequired, true);
            assert.equal(stored.tokens, null);
            await assert.rejects(manager.getAccessToken(), LoginRequiredError);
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
