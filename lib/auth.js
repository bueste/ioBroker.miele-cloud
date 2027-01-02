'use strict';

const { randomBytes } = require('node:crypto');
const { toHttpError } = require('./api');
const { HttpError, describeError } = require('./errors');
const { PROVIDERS, DOMESTIC_COUNTRIES } = require('./constants');

const MINUTE = 60_000;
// redirect address of the manual login: nothing has to listen there, the user copies the address
const MANUAL_REDIRECT = 'http://localhost';
// a started login has to be finished within this time
const LOGIN_TIMEOUT = 30 * MINUTE;
const MAX_TIMEOUT = 2_000_000_000;
// time between two attempts after a failed one, and the number of rejections that end the login
const RETRY_SPACING = 5 * MINUTE;
const MAX_REJECTIONS = 3;

/** Thrown if there is no usable login, the user has to sign in again */
class LoginRequiredError extends Error {
    /**
     * @param {string} message - why a new login is needed
     */
    constructor(message) {
        super(message);
        this.name = 'LoginRequiredError';
    }
}

/**
 * @param {string} provider - "auto", "legacy" or "domestic"
 * @param {string} country - ISO country code of the Miele account
 * @returns {'legacy' | 'domestic'} the provider to use
 */
function selectProvider(provider, country) {
    if (provider === 'legacy' || provider === 'domestic') {
        return provider;
    }
    return DOMESTIC_COUNTRIES.includes(String(country).toLowerCase()) ? 'domestic' : 'legacy';
}

/**
 * Takes the authorization code from what the user pasted: the address of the redirected page or the code itself
 *
 * @param {string} input - pasted text
 * @returns {{code: string, state: string | null}} code and, if an address was pasted, its state parameter
 */
function parseAuthResponse(input) {
    const text = String(input || '').trim();
    if (!text) {
        throw new Error('Nothing was pasted');
    }
    if (!/[?&](code|error)=/.test(text)) {
        if (/\s/.test(text) || text.includes('://')) {
            throw new Error('The pasted address contains no "code" parameter');
        }
        return { code: text, state: null };
    }
    const query = new URLSearchParams(text.slice(text.indexOf('?') + 1).split('#')[0]);
    const code = query.get('code');
    if (!code) {
        throw new Error(`Miele reported: ${query.get('error_description') || query.get('error')}`);
    }
    return { code, state: query.get('state') };
}

/**
 * OAuth2 authorization code flow and token refresh. The tokens are kept by the given storage.
 */
class TokenManager {
    /**
     * @param {object} options - settings
     * @param {'legacy' | 'domestic'} options.provider - OAuth provider
     * @param {string} options.clientId - client ID of the application registered at Miele
     * @param {string} options.clientSecret - client secret of that application
     * @param {{load: () => Promise<any>, save: (data: any) => Promise<void>}} options.storage - persistent storage
     * @param {{setTimeout: Function, clearTimeout: Function}} options.timers - timers bound to the adapter
     * @param {ioBroker.Logger} options.log - logger
     * @param {() => void} [options.onLoginRequired] - called when a refresh fails for good
     * @param {{authUrl: string, tokenUrl: string, scope: string}} [options.endpoints] - overrides the provider URLs
     */
    constructor(options) {
        this.options = options;
        this.endpoints = options.endpoints || PROVIDERS[options.provider];
        /** @type {any} */
        this.tokens = null;
        /** @type {any} */
        this.pending = null;
        /** @type {Promise<void> | null} */
        this.refreshing = null;
        /** @type {any} */
        this.timer = null;
        this.stopped = false;
        this.lastAttempt = 0;
        this.rejections = 0;
        /** @type {any} - error of the last refresh, null after a successful one */
        this.lastError = null;
    }

    /**
     * Loads the stored login
     *
     * @returns {Promise<boolean>} true if there is a login for the configured application
     */
    async init() {
        const data = await this.options.storage.load();
        this.pending = data?.pending || null;
        const tokens = data?.tokens;
        const matches =
            tokens && tokens.clientId === this.options.clientId && tokens.provider === this.options.provider;
        this.tokens = matches ? tokens : null;
        if (this.tokens) {
            this.scheduleRefresh();
        }
        return !!this.tokens;
    }

    /**
     * Starts a login
     *
     * @param {string} [redirectUri] - where Miele sends the browser after the login
     * @returns {Promise<string>} address of the Miele login page
     */
    async createLoginUrl(redirectUri = MANUAL_REDIRECT) {
        const state = randomBytes(16).toString('hex');
        this.pending = { state, redirectUri, createdAt: Date.now() };
        await this.persist();
        const url = new URL(this.endpoints.authUrl);
        url.searchParams.set('client_id', this.options.clientId);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('redirect_uri', redirectUri);
        url.searchParams.set('state', state);
        if (this.endpoints.scope) {
            url.searchParams.set('scope', this.endpoints.scope);
        }
        return url.toString();
    }

    /**
     * Finishes a login with the answer of the login page
     *
     * @param {string} input - pasted address or code
     * @returns {Promise<void>}
     */
    async completeLogin(input) {
        const { code, state } = parseAuthResponse(input);
        if (state !== null && this.pending && state !== this.pending.state) {
            throw new Error('The address belongs to an older login attempt, please open the login page again');
        }
        await this.exchangeCode(code);
    }

    /**
     * Finishes a login with the parameters of the redirect. The caller may be anybody who reaches the web
     * server, therefore only the answer to a login started here is accepted.
     *
     * @param {Record<string, any>} query - parameters of the redirect address
     * @returns {Promise<void>}
     */
    async completeCallback(query) {
        const decode = (/** @type {unknown} */ value) => {
            const text = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
            try {
                return decodeURIComponent(text);
            } catch {
                return text;
            }
        };
        const expired = !this.pending || Date.now() - (this.pending.createdAt || 0) > LOGIN_TIMEOUT;
        if (expired || decode(query?.state) !== this.pending.state) {
            throw new Error('This answer belongs to no current login, please start the login again');
        }
        const code = decode(query.code);
        if (!code) {
            throw new Error(`Miele reported: ${decode(query.error_description) || decode(query.error) || 'no code'}`);
        }
        await this.exchangeCode(code);
    }

    /**
     * @param {string} code - authorization code
     * @returns {Promise<void>}
     */
    async exchangeCode(code) {
        const answer = await this.requestToken({
            grant_type: 'authorization_code',
            code,
            redirect_uri: this.pending?.redirectUri || MANUAL_REDIRECT,
        });
        this.pending = null;
        await this.accept(answer);
    }

    /**
     * @param {Record<string, string>} parameters - parameters of the grant
     * @returns {Promise<any>} token answer
     */
    async requestToken(parameters) {
        const response = await fetch(this.endpoints.tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams({
                client_id: this.options.clientId,
                client_secret: this.options.clientSecret,
                ...parameters,
            }).toString(),
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
            throw await toHttpError(response);
        }
        return response.json();
    }

    /**
     * Stores a token answer and plans the next refresh
     *
     * @param {any} answer - token answer
     */
    async accept(answer) {
        if (!answer?.access_token) {
            throw new Error('The token answer contains no access token');
        }
        const now = Date.now();
        const lifetime = (Number(answer.expires_in) || 3600) * 1000;
        this.tokens = {
            provider: this.options.provider,
            clientId: this.options.clientId,
            accessToken: answer.access_token,
            // some providers only send a new refresh token if it changed
            refreshToken: answer.refresh_token || this.tokens?.refreshToken || '',
            obtainedAt: now,
            expiresAt: now + lifetime,
        };
        this.rejections = 0;
        this.lastError = null;
        await this.persist();
        this.scheduleRefresh();
    }

    /** Writes tokens and pending login to the storage */
    async persist() {
        await this.options.storage.save({ tokens: this.tokens, pending: this.pending });
    }

    /**
     * @returns {number} milliseconds before the expiry at which the token gets refreshed
     */
    refreshMargin() {
        const lifetime = this.tokens.expiresAt - this.tokens.obtainedAt;
        // a tenth of the lifetime, at least 5 minutes, but never more than half of it
        return Math.min(Math.max(lifetime / 10, 5 * MINUTE), lifetime / 2);
    }

    /**
     * Plans the next refresh
     *
     * @param {number} [delay] - fixed delay, used for retries
     */
    scheduleRefresh(delay) {
        this.options.timers.clearTimeout(this.timer);
        if (this.stopped || !this.tokens) {
            return;
        }
        const due = delay ?? Math.max(this.tokens.expiresAt - this.refreshMargin() - Date.now(), 1000);
        this.timer = this.options.timers.setTimeout(
            () => {
                // a long wait is split up because timers have an upper limit
                if (delay === undefined && due > MAX_TIMEOUT) {
                    this.scheduleRefresh();
                } else {
                    this.refresh().catch(error => this.options.log.debug(`Token refresh: ${error.message}`));
                }
            },
            Math.min(due, MAX_TIMEOUT),
        );
    }

    /**
     * Gets a new access token. Parallel calls share one request.
     *
     * @param {boolean} [accessRejected] - the API did not accept the current access token any more
     * @returns {Promise<void>}
     */
    refresh(accessRejected = false) {
        if (!this.refreshing) {
            this.refreshing = this.doRefresh(accessRejected).finally(() => (this.refreshing = null));
        }
        return this.refreshing;
    }

    /**
     * Performs the refresh request. The stored login is only given up after repeated rejections.
     *
     * @param {boolean} accessRejected - the API did not accept the current access token any more
     */
    async doRefresh(accessRejected) {
        if (!this.tokens?.refreshToken) {
            await this.giveUp('there is no refresh token');
        }
        // neither a stream that keeps answering 401 nor an outage of Miele may cause a stream of requests
        if ((accessRejected || this.lastError) && Date.now() - this.lastAttempt < RETRY_SPACING) {
            // the same error again, so that callers do not take the waiting for a new cause
            throw this.lastError || new Error('Waiting before the next token refresh');
        }
        this.lastAttempt = Date.now();
        try {
            const answer = await this.requestToken({
                grant_type: 'refresh_token',
                refresh_token: this.tokens.refreshToken,
            });
            await this.accept(answer);
            this.options.log.info(
                `Access token refreshed, valid until ${new Date(this.tokens.expiresAt).toISOString()}`,
            );
        } catch (error) {
            // an outage that lasts is reported once
            const repeated = this.lastError?.message === error.message;
            this.lastError = error;
            const rejected = error instanceof HttpError && [400, 401, 403].includes(error.status);
            const { kind, detail } = describeError(error);
            if (rejected && !accessRejected && Date.now() < this.tokens.expiresAt - MINUTE) {
                this.options.log.warn(
                    `Miele rejected the refresh of the access token (${kind} ${detail}). The current token is still valid, trying again in one hour.`,
                );
                this.scheduleRefresh(60 * MINUTE);
                throw error;
            }
            if (rejected && ++this.rejections >= MAX_REJECTIONS) {
                await this.giveUp(`${kind} ${detail}`);
            }
            this.options.log[repeated ? 'debug' : 'warn'](
                `The access token could not be refreshed: ${kind}${rejected ? ` ${detail}` : ''}. Trying again every 5 minutes.`,
            );
            this.scheduleRefresh(RETRY_SPACING + 1000);
            throw error;
        }
    }

    /**
     * Drops the stored login and asks for a new one
     *
     * @param {string} reason - why the login is of no use any more
     * @returns {Promise<never>} always rejects with a LoginRequiredError
     */
    async giveUp(reason) {
        this.options.log.error(
            `The stored login cannot be used any more (${reason}). Please sign in again in the instance settings.`,
        );
        this.tokens = null;
        await this.persist();
        this.options.onLoginRequired?.();
        throw new LoginRequiredError(reason);
    }

    /**
     * @returns {Promise<string>} a valid access token
     */
    async getAccessToken() {
        if (!this.tokens) {
            throw new LoginRequiredError('Not signed in');
        }
        if (Date.now() >= this.tokens.expiresAt - MINUTE) {
            await this.refresh();
        }
        return this.tokens.accessToken;
    }

    /** Stops the refresh timer */
    stop() {
        this.stopped = true;
        this.options.timers.clearTimeout(this.timer);
    }
}

module.exports = { TokenManager, LoginRequiredError, selectProvider, parseAuthResponse, MANUAL_REDIRECT };
