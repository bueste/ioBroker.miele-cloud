'use strict';

const { HttpError } = require('./errors');

const REQUEST_TIMEOUT = 30_000;

/**
 * Reads the error message of a rejected request
 *
 * @param {Response} response - response with an error status
 * @returns {Promise<HttpError>} error carrying status and server message
 */
async function toHttpError(response) {
    let detail = '';
    try {
        const text = await response.text();
        try {
            const body = JSON.parse(text);
            detail = body.message || body.error_description || body.error || text;
        } catch {
            detail = text;
        }
    } catch {
        // the body is optional, the status is what counts
    }
    return new HttpError(response.status, String(detail).trim().slice(0, 300));
}

/** Requests of the Miele 3rd Party API, without any state of their own except the access token source */
class MieleApi {
    /**
     * @param {object} options - settings
     * @param {string} options.baseUrl - base URL of the device API
     * @param {() => Promise<string>} options.getAccessToken - returns a valid access token
     * @param {string} options.userAgent - value of the User-Agent header
     * @param {string} [options.language] - language of the localized texts
     */
    constructor({ baseUrl, getAccessToken, userAgent, language = 'en' }) {
        this.baseUrl = baseUrl.replace(/\/$/, '');
        this.getAccessToken = getAccessToken;
        this.userAgent = userAgent;
        this.language = language;
    }

    /**
     * @param {string} accept - media type of the expected answer
     * @returns {Promise<Record<string, string>>} headers of an authorized request
     */
    async headers(accept = 'application/json') {
        return {
            Authorization: `Bearer ${await this.getAccessToken()}`,
            Accept: accept,
            'Accept-Language': this.language,
            'User-Agent': this.userAgent,
        };
    }

    /**
     * @param {string} method - HTTP method
     * @param {string} path - path below the base URL
     * @param {object} [body] - JSON body
     * @returns {Promise<any>} parsed answer, null if there is none
     */
    async request(method, path, body) {
        const headers = await this.headers();
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const response = await fetch(`${this.baseUrl}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        });
        if (!response.ok) {
            throw await toHttpError(response);
        }
        const text = await response.text();
        return text ? JSON.parse(text) : null;
    }

    /**
     * @param {string} deviceId - serial number of the appliance
     * @param {object} command - body of the actions request
     * @returns {Promise<any>} answer of the API
     */
    sendAction(deviceId, command) {
        return this.request('PUT', `/devices/${encodeURIComponent(deviceId)}/actions`, command);
    }

    /**
     * @param {string} deviceId - serial number of the appliance
     * @returns {Promise<Array<{programId: number, program?: string}>>} programs the appliance offers
     */
    async getPrograms(deviceId) {
        const result = await this.request(
            'GET',
            `/devices/${encodeURIComponent(deviceId)}/programs?language=${this.language}`,
        );
        return Array.isArray(result) ? result : [];
    }

    /**
     * @param {string} deviceId - serial number of the appliance
     * @param {object} program - body of the programs request, at least the programId
     * @returns {Promise<any>} answer of the API
     */
    startProgram(deviceId, program) {
        return this.request('PUT', `/devices/${encodeURIComponent(deviceId)}/programs`, program);
    }

    /**
     * Opens the event stream of all appliances
     *
     * @param {AbortSignal} signal - aborts the stream
     * @returns {Promise<Response>} response whose body delivers the events
     */
    async openEventStream(signal) {
        const response = await fetch(`${this.baseUrl}/devices/all/events?language=${this.language}`, {
            headers: await this.headers('text/event-stream'),
            signal,
        });
        if (!response.ok) {
            throw await toHttpError(response);
        }
        return response;
    }
}

module.exports = { MieleApi, toHttpError };
