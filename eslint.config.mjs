// ioBroker eslint template configuration file for js and ts files
// Please note that esm or react based modules need additional modules loaded.
import config from '@iobroker/eslint-config';

export default [
    ...config,
    {
        // specify files to exclude from linting here
        ignores: [
            '.dev-server/',
            '.vscode/',
            '**/*.test.js',
            'test/**/*.js',
            '*.config.mjs',
            'build',
            'dist',
            'admin/words.js',
            'admin/admin.d.ts',
            'admin/blockly.js',
            '**/adapter-config.d.ts',
            'widgets/**/*.js'
        ],
    },
    {
        rules: {
            // plain JavaScript: the JSDoc types are what "npm run check" (tsc) verifies,
            // the rules meant for TypeScript sources would remove them
            'jsdoc/check-tag-names': 'off',
            'jsdoc/reject-any-type': 'off',
            'jsdoc/reject-function-type': 'off',
        },
    },
];
