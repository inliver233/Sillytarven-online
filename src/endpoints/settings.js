import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import _ from 'lodash';
import bytes from 'bytes';

import { SETTINGS_FILE } from '../constants.js';
import { getConfigValue, generateTimestamp, removeOldBackups } from '../util.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { beginEndpointPerformance } from '../performance-monitor.js';
import { invalidateSettingsCache, registerSettingsCache, SettingsCache } from '../settings-cache.js';
import { createSettingsSaveHandler } from '../settings-save.js';

const ENABLE_EXTENSIONS = !!getConfigValue('extensions.enabled', true, 'boolean');
const ENABLE_EXTENSIONS_AUTO_UPDATE = !!getConfigValue('extensions.autoUpdate', true, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const ENABLE_CHAT_PAGING = !!getConfigValue('performance.chatPaging.enabled', true, 'boolean');
const ENABLE_LONG_CHAT_DOM_RENDER_OPTIMIZATION = !!getConfigValue('performance.longChatDomRenderOptimization.enabled', true, 'boolean');
const ENABLE_TELEMETRY = !!getConfigValue('performance.telemetry.enabled', true, 'boolean');
const settingsCache = new SettingsCache({
    enabled: getConfigValue('performance.settingsCache.enabled', true, 'boolean'),
    ioConcurrency: getConfigValue('performance.settingsCache.ioConcurrency', 8, 'number'),
    ttlMs: getConfigValue('performance.settingsCache.ttlMs', 30_000, 'number'),
    signatureTtlMs: getConfigValue('performance.settingsCache.signatureTtlMs', 5_000, 'number'),
    maxEntries: getConfigValue('performance.settingsCache.maxEntries', 100, 'number'),
    maxBytes: getConfigValue('performance.settingsCache.maxBytes', 100 * 1024 * 1024, 'number'),
});
registerSettingsCache(settingsCache);
const ENABLE_REQUEST_COMPRESSION = !!getConfigValue('performance.requestCompression.enabled', false, 'boolean');
const REQUEST_COMPRESSION_MIN = bytes.parse(getConfigValue('performance.requestCompression.minPayloadSize', '256kb'));
const REQUEST_COMPRESSION_MAX = bytes.parse(getConfigValue('performance.requestCompression.maxPayloadSize', '8mb'));
const REQUEST_COMPRESSION_TIMEOUT = Number(getConfigValue('performance.requestCompression.timeout', 3000, 'number'));

// 10 minutes
const AUTOSAVE_INTERVAL = 10 * 60 * 1000;

/**
 * Map of functions to trigger settings autosave for a user.
 * @type {Map<string, function>}
 */
const AUTOSAVE_FUNCTIONS = new Map();

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @returns {void}
 */
function triggerAutoSave(handle) {
    if (!AUTOSAVE_FUNCTIONS.has(handle)) {
        const throttledAutoSave = _.throttle(() => backupUserSettings(handle, true), AUTOSAVE_INTERVAL);
        AUTOSAVE_FUNCTIONS.set(handle, throttledAutoSave);
    }

    const functionToCall = AUTOSAVE_FUNCTIONS.get(handle);
    if (functionToCall && typeof functionToCall === 'function') {
        functionToCall();
    }
}

/**
 * Gets backup file prefix for user settings.
 * @param {string} handle User handle
 * @returns {string} File prefix
 */
export function getSettingsBackupFilePrefix(handle) {
    return `settings_${handle}_`;
}

async function backupSettings() {
    try {
        const userHandles = await getAllUserHandles();

        for (const handle of userHandles) {
            try {
                backupUserSettings(handle, true);
            } catch (err) {
                console.error(`Could not backup settings file for ${handle}`, err);
            }
            // Each backup is synchronous file I/O; yield so requests keep being served.
            await new Promise(resolve => setImmediate(resolve));
        }
    } catch (err) {
        console.error('Could not backup settings file', err);
    }
}

/**
 * Makes a backup of the user's settings file.
 * @param {string} handle User handle
 * @param {boolean} preventDuplicates Prevent duplicate backups
 * @returns {void}
 */
function backupUserSettings(handle, preventDuplicates) {
    const userDirectories = getUserDirectories(handle);

    if (!fs.existsSync(userDirectories.root)) {
        return;
    }

    const backupFile = path.join(userDirectories.backups, `${getSettingsBackupFilePrefix(handle)}${generateTimestamp()}.json`);
    const sourceFile = path.join(userDirectories.root, SETTINGS_FILE);

    if (preventDuplicates && isDuplicateBackup(handle, sourceFile)) {
        return;
    }

    if (!fs.existsSync(sourceFile)) {
        return;
    }

    fs.copyFileSync(sourceFile, backupFile);
    removeOldBackups(userDirectories.backups, `settings_${handle}`);
}

/**
 * Checks if the backup would be a duplicate.
 * @param {string} handle User handle
 * @param {string} sourceFile Source file path
 * @returns {boolean} True if the backup is a duplicate
 */
function isDuplicateBackup(handle, sourceFile) {
    const latestBackup = getLatestBackup(handle);
    if (!latestBackup) {
        return false;
    }
    return areFilesEqual(latestBackup, sourceFile);
}

/**
 * Returns true if the two files are equal.
 * @param {string} file1 File path
 * @param {string} file2 File path
 */
function areFilesEqual(file1, file2) {
    if (!fs.existsSync(file1) || !fs.existsSync(file2)) {
        return false;
    }

    const content1 = fs.readFileSync(file1);
    const content2 = fs.readFileSync(file2);
    return content1.toString() === content2.toString();
}

/**
 * Gets the latest backup file for a user.
 * @param {string} handle User handle
 * @returns {string|null} Latest backup file. Null if no backup exists.
 */
function getLatestBackup(handle) {
    const userDirectories = getUserDirectories(handle);
    const backupFiles = fs.readdirSync(userDirectories.backups)
        .filter(x => x.startsWith(getSettingsBackupFilePrefix(handle)))
        .map(x => ({ name: x, ctime: fs.statSync(path.join(userDirectories.backups, x)).ctimeMs }));
    const latestBackup = backupFiles.sort((a, b) => b.ctime - a.ctime)[0]?.name;
    if (!latestBackup) {
        return null;
    }
    return path.join(userDirectories.backups, latestBackup);
}

export const router = express.Router();

router.post('/save', createSettingsSaveHandler({
    onSuccess: (request) => {
        invalidateSettingsCache(request.user.profile.handle);
        triggerAutoSave(request.user.profile.handle);
    },
}));

function loadSettingsPayload(request) {
    return settingsCache.get({
        userKey: request.user.profile.handle,
        directories: request.user.directories,
        runtimeConfig: {
            enable_extensions: ENABLE_EXTENSIONS,
            enable_extensions_auto_update: ENABLE_EXTENSIONS_AUTO_UPDATE,
            enable_accounts: ENABLE_ACCOUNTS,
            chat_paging_enabled: ENABLE_CHAT_PAGING,
            long_chat_dom_render_optimization_enabled: ENABLE_LONG_CHAT_DOM_RENDER_OPTIMIZATION,
            telemetry_enabled: ENABLE_TELEMETRY,
            request_compression: {
                enabled: ENABLE_REQUEST_COMPRESSION,
                minPayloadSize: REQUEST_COMPRESSION_MIN || 0,
                maxPayloadSize: REQUEST_COMPRESSION_MAX || 0,
                timeout: REQUEST_COMPRESSION_TIMEOUT || 0,
            },
        },
    });
}

// Wintermute's code
router.post('/get', async (request, response) => {
    // Callers that need one list (world names, Quick Reply sets) name it and get
    // just that, instead of every preset of the user once more.
    const fields = Array.isArray(request.body?.fields) ? request.body.fields.filter(field => typeof field === 'string') : null;
    if (fields?.length) {
        try {
            const { payload } = await loadSettingsPayload(request);
            return response.send(Object.fromEntries(fields.filter(field => Object.hasOwn(payload, field)).map(field => [field, payload[field]])));
        } catch (error) {
            console.error('Failed to build settings payload:', error);
            return response.sendStatus(500);
        }
    }

    const performanceTimer = beginEndpointPerformance(request, 'settings-get');
    try {
        const result = await performanceTimer.measureAsync('load', () => loadSettingsPayload(request));
        performanceTimer.increment(`settings-cache-${result.state}`);
        performanceTimer.setCacheState(result.state === 'miss' ? 'miss' : 'hit');
        if (result.state === 'miss') {
            performanceTimer.addDuration('file-read', result.metrics.readMs);
            performanceTimer.addDuration('json-parse', result.metrics.parseMs);
            performanceTimer.setCounter('directories', result.metrics.directories);
            performanceTimer.setCounter('files-read', result.metrics.filesRead);
            performanceTimer.setCounter('invalid-files', result.metrics.invalidFiles);
            performanceTimer.setCounter('read-bytes', result.metrics.readBytes);
        }
        performanceTimer.startPhase('serialize');
        // The page shows how much of this download has arrived. The body is compressed on its
        // way out, so there is no Content-Length for it to go by: tell it the size here.
        const body = JSON.stringify(result.payload);
        response.setHeader('X-Uncompressed-Length', Buffer.byteLength(body));
        return response.type('json').send(body);
    } catch (error) {
        console.error('Failed to build settings payload:', error);
        return response.sendStatus(500);
    }
});

router.post('/get-snapshots', async (request, response) => {
    try {
        const snapshots = fs.readdirSync(request.user.directories.backups);
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);
        const userSnapshots = snapshots.filter(x => x.startsWith(userFilesPattern));

        const result = userSnapshots.map(x => {
            const stat = fs.statSync(path.join(request.user.directories.backups, x));
            return { date: stat.ctimeMs, name: x, size: stat.size };
        });

        response.json(result);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        const content = fs.readFileSync(snapshotPath, 'utf8');

        response.send(content);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/make-snapshot', async (request, response) => {
    try {
        backupUserSettings(request.user.profile.handle, false);
        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        fs.rmSync(pathToSettings, { force: true });
        fs.copyFileSync(snapshotPath, pathToSettings);

        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

/**
 * Initializes the settings endpoint
 */
export async function init() {
    // Backing up every user's settings reads and copies thousands of files on
    // large installs. It is only a safety net, so it must not keep the HTTP
    // listener offline during startup.
    void backupSettings();
}
