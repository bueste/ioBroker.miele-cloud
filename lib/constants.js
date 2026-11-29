'use strict';

/** Base URL of the device API (devices, actions, programs, events) */
const API_BASE_URL = 'https://api.mcs3.miele.com/v1';

/**
 * OAuth2 providers, see https://developer.miele.com/docs/authorization.
 * The "domestic" provider is only offered in some countries, all others use the "legacy" provider.
 */
const PROVIDERS = {
    legacy: {
        authUrl: 'https://api.mcs3.miele.com/thirdparty/login',
        tokenUrl: 'https://api.mcs3.miele.com/thirdparty/token',
        scope: '',
    },
    domestic: {
        authUrl: 'https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/auth',
        tokenUrl: 'https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/token',
        scope: 'openid mcs_thirdparty_read mcs_thirdparty_write',
    },
};

/** Countries listed by Miele for the domestic provider */
const DOMESTIC_COUNTRIES = [
    'at',
    'be',
    'bg',
    'cn',
    'cy',
    'cz',
    'de',
    'dk',
    'ee',
    'es',
    'fi',
    'fr',
    'gr',
    'hr',
    'hu',
    'ie',
    'it',
    'lt',
    'lu',
    'lv',
    'nl',
    'pl',
    'pt',
    'ro',
    'se',
    'si',
    'sk',
];

/** Value the API sends for "no reading", some appliances also send it already divided by 100 */
const NO_VALUE = [-32768, -32766, -3276800];

/** Device status codes (state.status.value_raw) */
const STATUS = {
    OFF: 1,
    ON: 2,
    PROGRAMMED: 3,
    WAITING_TO_START: 4,
    IN_USE: 5,
    PAUSE: 6,
    SUPERFREEZING: 13,
    SUPERCOOLING: 14,
    SUPERHEATING: 15,
    SUPERCOOLING_SUPERFREEZING: 146,
    NOT_CONNECTED: 255,
};

/** Values of the "processAction" command */
const PROCESS_ACTION = {
    START: 1,
    STOP: 2,
    PAUSE: 3,
    START_SUPERFREEZING: 4,
    STOP_SUPERFREEZING: 5,
    START_SUPERCOOLING: 6,
    STOP_SUPERCOOLING: 7,
};

/** Values of the "light" and "ambientLight" fields */
const LIGHT = { ON: 1, OFF: 2 };

/** Languages the API can translate its texts to */
const API_LANGUAGES = ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'ru'];

module.exports = {
    API_BASE_URL,
    PROVIDERS,
    DOMESTIC_COUNTRIES,
    NO_VALUE,
    STATUS,
    PROCESS_ACTION,
    LIGHT,
    API_LANGUAGES,
};
