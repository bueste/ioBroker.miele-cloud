'use strict';

/** Error of an HTTP request that reached the server and was rejected */
class HttpError extends Error {
    /**
     * @param {number} status - HTTP status code
     * @param {string} [detail] - message of the server
     */
    constructor(status, detail = '') {
        super(`HTTP ${status}${detail ? `: ${detail}` : ''}`);
        this.name = 'HttpError';
        this.status = status;
        this.detail = detail;
    }
}

const NETWORK_REASONS = [
    {
        pattern: /other side closed|UND_ERR_SOCKET/,
        text: 'the connection was closed by the remote side (Miele or a network device in between)',
    },
    { pattern: /ECONNRESET/, text: 'the connection was reset by the remote side' },
    { pattern: /ECONNABORTED/, text: 'the connection was aborted on this host (operating system or network)' },
    { pattern: /ENOTFOUND|EAI_AGAIN/, text: 'the server name could not be resolved (DNS or internet connection)' },
    {
        pattern: /ENETUNREACH|EHOSTUNREACH|ENETDOWN/,
        text: 'the network is unreachable (check the internet connection)',
    },
    { pattern: /ECONNREFUSED/, text: 'the connection was refused' },
    { pattern: /ETIMEDOUT|TimeoutError|TIMEOUT/i, text: 'timeout, no answer from the network or the server' },
    { pattern: /CERT|certificate/i, text: 'the TLS certificate was not accepted' },
];

const HTTP_REASONS = {
    401: 'the access token was rejected',
    403: 'access denied',
    404: 'not found',
    429: 'too many requests (rate limit)',
    503: 'service unavailable or request limit reached',
};

/**
 * Collects the texts and codes of an error and of its causes
 *
 * @param {unknown} error - any thrown value
 * @returns {string} the chain, joined with colons
 */
function errorText(error) {
    const parts = [];
    let current = /** @type {any} */ (error);
    for (let depth = 0; current && depth < 5; depth++) {
        const message = current.message || String(current);
        const code = current.code && typeof current.code === 'string' ? current.code : '';
        parts.push(code && !message.includes(code) ? `${message} (${code})` : message);
        current = current.cause;
    }
    return parts.join(': ') || 'unknown error';
}

/**
 * Describes an error for the log
 *
 * @param {unknown} error - any thrown value
 * @returns {{kind: string, detail: string}} readable cause and the original error text
 */
function describeError(error) {
    if (error instanceof HttpError) {
        const fallback = error.status >= 500 ? 'server error' : 'the request was not accepted';
        const reason = HTTP_REASONS[/** @type {keyof typeof HTTP_REASONS} */ (error.status)] || fallback;
        return { kind: `HTTP ${error.status}, ${reason}`, detail: error.detail };
    }
    const detail = errorText(error);
    const known = NETWORK_REASONS.find(reason => reason.pattern.test(detail));
    return known ? { kind: known.text, detail } : { kind: detail, detail: '' };
}

module.exports = { HttpError, describeError, errorText };
