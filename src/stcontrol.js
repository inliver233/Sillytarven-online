import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import fetch from 'node-fetch';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { getConfigValue } from './util.js';
import { canPersistSharedState, onActivate } from './process-lifecycle.js';

export const STCONTROL_MODES = Object.freeze({
    MANAGED: 'managed',
    UNREACHABLE: 'controller-unreachable',
    INDEPENDENT: 'independent',
    DRAINING: 'independent-draining',
});

export const STCONTROL_CAPABILITIES = Object.freeze([
    'account_inventory_paging',
    'account_restore',
    'activity_leases',
    'activity_ownership',
    'control_mode',
    'independent_reconciliation',
    'login_handoff',
    'local_account_proof',
    'node_admin_handoff',
    'node_admin_verify',
    'oauth_identity_sync',
    'password_update',
    'registration_policy',
    'registration_policy_methods',
    'snapshot_boundary',
    'user_data_fault_freeze',
    'user_data_fault_release',
    'user_provision',
    'write_gate',
]);

const STATE_VERSION = 9;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLOCK_SKEW_SECONDS = 60;
const DEFAULT_SESSION_IDLE_MS = 15 * 60 * 1000;
const DEFAULT_FOREGROUND_HEARTBEAT_MS = 2 * 60 * 1000;
const DEFAULT_BACKGROUND_HEARTBEAT_MS = 5 * 60 * 1000;
const MIN_SESSION_IDLE_MS = 60 * 1000;
const MAX_SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const MIN_HEARTBEAT_MS = 10 * 1000;
const MAX_NONCES = 2000;
const MAX_TAKEOVER_CHALLENGES = 1000;
const MAX_ACTIVITY_LEASE_CONFIRMATIONS = 10_000;
const MAX_ACTIVITY_LEASE_MS = (24 * 60 + 5) * 60 * 1000;
// Stop local writes before the Controller deadline so bounded clock skew can
// never let an isolated old node overlap a newly granted writer.
const ACTIVITY_LEASE_FENCE_MARGIN_MS = 60 * 1000;
const MAX_SESSION_ACTIVITY_CHECKPOINT_MS = 5 * 60 * 1000;
const DEFAULT_SNAPSHOT_GATE_LEASE_MS = 30 * 1000;
const MIN_SNAPSHOT_GATE_LEASE_MS = 10 * 1000;
const MAX_SNAPSHOT_GATE_LEASE_MS = 5 * 60 * 1000;
const TAKEOVER_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const PROCESS_INSTANCE_ID = crypto.randomUUID();
const VALID_MODES = new Set(Object.values(STCONTROL_MODES));
const INTERNAL_PATH_PREFIX = '/api/stcontrol/internal';

let cachedState;
let cachedStatePath;
let stateQueue = Promise.resolve();
const operationQueues = new Map();

function getNodeId() {
    return Number(getConfigValue('stcontrol.nodeId', 0, 'number'));
}

function getAgentPsk() {
    return String(process.env.STCONTROL_AGENT_PSK || getConfigValue('stcontrol.agentPsk', '', 'string'));
}

// Returns a node-keyed revision fence without exposing a reusable digest of
// local account or OAuth subject facts to the Controller.
export function stcontrolInventoryRevision(material) {
    const psk = getAgentPsk();
    if (!psk) throw new Error('stcontrol agent credential is unavailable');
    return crypto.createHmac('sha256', psk)
        .update('stcontrol-account-inventory:v1\n')
        .update(material)
        .digest('hex');
}

export function isStcontrolEnabled() {
    return Boolean(getConfigValue('stcontrol.enabled', false, 'boolean'));
}

export function getStcontrolControllerUrl() {
    return String(getConfigValue('stcontrol.controllerUrl', '', 'string')).replace(/\/+$/, '');
}

/**
 * A browser asking this node for its sign-in or sign-up page, while the Controller runs accounts:
 * where to send it. The node has neither page then (it answers 423 JSON, a dead end on screen);
 * the Controller has both. Native sign-in stays here while the node runs independently (outage).
 * @param {'login'|'register'} page Page asked for
 * @param {string} [controllerUrl] Controller address (the configured one by default)
 * @returns {string} Controller page to go to, or '' to answer as before
 */
export function getControllerAccountPage(page, controllerUrl = getStcontrolControllerUrl()) {
    if (!isStcontrolEnabled() || !/^https?:\/\//i.test(controllerUrl)) return '';
    if (page === 'login' && loadStateSync().mode === STCONTROL_MODES.INDEPENDENT) return '';
    return `${controllerUrl.replace(/\/+$/, '')}/${page}`;
}

export function getStcontrolAgentUrl() {
    return String(getConfigValue('stcontrol.agentUrl', '', 'string')).replace(/\/+$/, '');
}

function boundedInteger(value, fallback, minimum, maximum) {
    return Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

/**
 * Return the public, non-secret timing policy shared by the adapter and its
 * browser heartbeat. Heartbeats are capped below half of the idle window so
 * a delayed interval cannot routinely expire an otherwise open page.
 */
export function getStcontrolActivityPolicy() {
    const sessionIdleMs = boundedInteger(
        getConfigValue('stcontrol.sessionIdleMs', DEFAULT_SESSION_IDLE_MS, 'number'),
        DEFAULT_SESSION_IDLE_MS,
        MIN_SESSION_IDLE_MS,
        MAX_SESSION_IDLE_MS,
    );
    const heartbeatMaximum = Math.max(MIN_HEARTBEAT_MS, Math.floor(sessionIdleMs / 2));
    const heartbeat = (key, fallback) => Math.min(heartbeatMaximum, boundedInteger(
        getConfigValue(key, fallback, 'number'),
        fallback,
        MIN_HEARTBEAT_MS,
        MAX_SESSION_IDLE_MS,
    ));
    return Object.freeze({
        sessionIdleMs,
        foregroundHeartbeatMs: heartbeat('stcontrol.foregroundHeartbeatMs', DEFAULT_FOREGROUND_HEARTBEAT_MS),
        backgroundHeartbeatMs: heartbeat('stcontrol.backgroundHeartbeatMs', DEFAULT_BACKGROUND_HEARTBEAT_MS),
    });
}

export function getStcontrolSnapshotGatePolicy() {
    return Object.freeze({
        leaseMs: boundedInteger(
            getConfigValue('stcontrol.snapshotGateLeaseMs', DEFAULT_SNAPSHOT_GATE_LEASE_MS, 'number'),
            DEFAULT_SNAPSHOT_GATE_LEASE_MS,
            MIN_SNAPSHOT_GATE_LEASE_MS,
            MAX_SNAPSHOT_GATE_LEASE_MS,
        ),
    });
}

function statePath() {
    const dataRoot = globalThis.DATA_ROOT || process.cwd();
    return path.join(dataRoot, '_stcontrol', 'adapter-state.json');
}

function migrateLegacyStateFile() {
    const dataRoot = globalThis.DATA_ROOT || process.cwd();
    const legacyPath = path.join(dataRoot, '_storage', 'stcontrol-adapter-state.json');
    const currentPath = statePath();
    if (!fs.existsSync(legacyPath) || fs.existsSync(currentPath)) return;
    fs.mkdirSync(path.dirname(currentPath), { recursive: true, mode: 0o700 });
    try {
        fs.renameSync(legacyPath, currentPath);
    } catch (error) {
        if (error?.code !== 'EXDEV') throw error;
        fs.copyFileSync(legacyPath, currentPath, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(currentPath, 0o600);
        fs.unlinkSync(legacyPath);
    }
}

function initialState() {
    return {
        version: STATE_VERSION,
        mode: STCONTROL_MODES.MANAGED,
        modeGeneration: 1,
        controllerGeneration: Math.max(0, Number(getConfigValue('stcontrol.controllerGeneration', 0, 'number'))),
        reasonCode: 'initial',
        changedAt: new Date().toISOString(),
        runtimeInstanceId: PROCESS_INSTANCE_ID,
        nonces: [],
        operations: {},
        releasedDataFaults: {},
        gates: {},
        sessions: {},
        lastActiveOwners: {},
        takeoverChallenges: {},
        pendingSyncUsers: {},
        leases: {},
        leaseConfirmationAt: 0,
        registrationPolicy: { fingerprint: '', version: 0 },
    };
}

function validateLoadedState(value) {
    if (value?.version === 1) {
        value.leases = {};
    }
    if (value?.version === 1 || value?.version === 2) {
        for (const [handle, fact] of Object.entries(value.pendingSyncUsers || {})) {
            value.pendingSyncUsers[handle] = {
                marker: crypto.randomUUID(),
                changedAt: Number(fact?.changedAt || Date.now()),
                reason: String(fact?.reason || 'legacy_pending_sync'),
            };
        }
        value.version = 3;
    }
    if (value?.version === 3) {
        value.takeoverChallenges = {};
        value.version = 4;
    }
    if (value?.version === 4) {
        // Version 4 leases did not carry a Controller-confirmed deadline. They
        // deliberately start expired after upgrade until the Agent forwards a
        // fresh exact confirmation; retaining an unbounded writer would permit
        // A/B writes during a Controller↔Agent partition.
        for (const lease of Object.values(value.leases || {})) {
            if (lease && typeof lease === 'object') {
                lease.leaseExpiresAt = 0;
                lease.confirmedAt = 0;
            }
        }
        value.leaseConfirmationAt = 0;
        value.version = 5;
    }
    if (value?.version === 5) {
        // Earlier snapshot gates had no bounded lease, so an Agent crash after
        // quiescing could leave one user frozen indefinitely. Preserve only a
        // still-recent legacy gate and make it expire without trusting a new
        // process to remember the old in-flight snapshot.
        for (const gate of Object.values(value.gates || {})) {
            if (!gate || typeof gate !== 'object' || gate.kind === 'data_fault') continue;
            gate.kind = 'snapshot';
            const createdAt = Number.isSafeInteger(gate.createdAt) ? gate.createdAt : 0;
            gate.expiresAt = createdAt + DEFAULT_SNAPSHOT_GATE_LEASE_MS;
        }
        value.version = 6;
    }
    if (value?.version === 6) {
        for (const gate of Object.values(value.gates || {})) {
            if (!gate || typeof gate !== 'object' || gate.kind !== 'data_fault' ||
                Number.isSafeInteger(gate.globalUserId) && gate.globalUserId > 0) {
                continue;
            }
            gate.legacyGlobalUserIdMissing = true;
            delete gate.globalUserId;
        }
        value.version = 7;
    }
    if (value?.version === 7) {
        // Successful releases need a fault-scoped tombstone independent of
        // the bounded general operation replay cache. Otherwise unrelated
        // traffic could evict the only proof needed to converge a Controller
        // generation rollover after the node-local delete already committed.
        value.releasedDataFaults = {};
        for (const [operationKey, operation] of Object.entries(value.operations || {})) {
            const result = operation?.result;
            if (!operationKey.startsWith('data-fault-release:') || result?.ok !== true || result.released !== true ||
                !UUID_PATTERN.test(result.fault_id || '') || !exactPositiveInteger(result.global_user_id) ||
                typeof result.handle !== 'string' || !result.handle || result.handle.length > 128 ||
                !exactPositiveInteger(result.activity_epoch)) {
                continue;
            }
            const completedAt = Date.parse(operation.completedAt);
            value.releasedDataFaults[result.fault_id] = {
                globalUserId: result.global_user_id,
                handle: result.handle,
                activityEpoch: result.activity_epoch,
                releasedAt: Number.isFinite(completedAt) && completedAt >= 0 ? completedAt : 0,
            };
        }
        value.version = 8;
    }
    if (value?.version === 8) {
        value.registrationPolicy = { fingerprint: '', version: 0 };
        value.version = STATE_VERSION;
    }
    if (!value || value.version !== STATE_VERSION || !VALID_MODES.has(value.mode) ||
        !Number.isSafeInteger(value.modeGeneration) || value.modeGeneration < 1 ||
        !Number.isSafeInteger(value.controllerGeneration) || value.controllerGeneration < 0 ||
        !Number.isSafeInteger(value.leaseConfirmationAt) || value.leaseConfirmationAt < 0 ||
        !value.registrationPolicy || typeof value.registrationPolicy !== 'object' ||
        !Number.isSafeInteger(value.registrationPolicy.version) || value.registrationPolicy.version < 0 ||
        value.registrationPolicy.version > 0 && !/^[a-f0-9]{64}$/.test(value.registrationPolicy.fingerprint || '') ||
        value.registrationPolicy.version === 0 && value.registrationPolicy.fingerprint !== '' ||
        value.runtimeInstanceId !== undefined && !UUID_PATTERN.test(value.runtimeInstanceId)) {
        throw new Error('Invalid persisted stcontrol adapter state');
    }
    for (const key of ['nonces', 'operations', 'releasedDataFaults', 'gates', 'sessions', 'lastActiveOwners', 'takeoverChallenges', 'pendingSyncUsers', 'leases']) {
        if (key === 'nonces' ? !Array.isArray(value[key]) : !value[key] || typeof value[key] !== 'object' || Array.isArray(value[key])) {
            throw new Error('Invalid persisted stcontrol adapter state');
        }
    }
    for (const [handle, fact] of Object.entries(value.pendingSyncUsers)) {
        if (!handle || handle.length > 128 || !UUID_PATTERN.test(fact?.marker || '') ||
            !Number.isSafeInteger(fact?.changedAt) || fact.changedAt < 0 ||
            typeof fact?.reason !== 'string' || fact.reason.length > 128) {
            throw new Error('Invalid persisted stcontrol pending synchronization state');
        }
    }
    for (const [faultId, released] of Object.entries(value.releasedDataFaults)) {
        if (!UUID_PATTERN.test(faultId) || !exactPositiveInteger(released?.globalUserId) ||
            typeof released?.handle !== 'string' || !released.handle || released.handle.length > 128 ||
            !exactPositiveInteger(released?.activityEpoch) ||
            !Number.isSafeInteger(released?.releasedAt) || released.releasedAt < 0) {
            throw new Error('Invalid persisted stcontrol data fault release');
        }
    }
    for (const [digest, challenge] of Object.entries(value.takeoverChallenges)) {
        if (!/^[a-f0-9]{64}$/i.test(digest) || !challenge ||
            typeof challenge.handle !== 'string' || challenge.handle.length > 128 ||
            !/^[a-f0-9]{64}$/i.test(challenge.parentClaimId || '') ||
            !UUID_PATTERN.test(challenge.operationId || '') ||
            !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= 0) {
            throw new Error('Invalid persisted stcontrol takeover challenge');
        }
    }
    for (const [handle, lease] of Object.entries(value.leases)) {
        if (!validActivityLeaseConfirmation({ handle, ...lease }, { allowExpired: true })) {
            throw new Error('Invalid persisted stcontrol activity lease');
        }
    }
    for (const [handle, gate] of Object.entries(value.gates)) {
        if (!handle || handle.length > 128 || !gate || typeof gate !== 'object' || Array.isArray(gate) ||
            !Number.isSafeInteger(gate.activityEpoch) || gate.activityEpoch <= 0 ||
            !Number.isSafeInteger(gate.createdAt) || gate.createdAt < 0) {
            throw new Error('Invalid persisted stcontrol write gate');
        }
        if (gate.kind === 'data_fault') {
            const exactGlobalUserId = Number.isSafeInteger(gate.globalUserId) && gate.globalUserId > 0;
            const legacyGlobalUserIdMissing = gate.legacyGlobalUserIdMissing === true && gate.globalUserId === undefined;
            if (!UUID_PATTERN.test(gate.faultId || '') || (!exactGlobalUserId && !legacyGlobalUserIdMissing)) {
                throw new Error('Invalid persisted stcontrol write gate');
            }
            continue;
        }
        if (gate.kind !== 'snapshot' || !UUID_PATTERN.test(gate.workflowId || '') || !UUID_PATTERN.test(gate.snapshotId || '') ||
            typeof gate.freezeToken !== 'string' || gate.freezeToken.length < 32 || gate.freezeToken.length > 128 ||
            !Number.isSafeInteger(gate.expiresAt) || gate.expiresAt <= gate.createdAt) {
            throw new Error('Invalid persisted stcontrol write gate');
        }
    }
    return value;
}

function persistState(state) {
    // During a hot reload only the serving process owns the adapter state.
    if (!canPersistSharedState()) return;
    const filePath = statePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileAtomicSync(filePath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function loadStateSync() {
    migrateLegacyStateFile();
    const filePath = statePath();
    if (cachedState && cachedStatePath === filePath) {
        return cachedState;
    }
    cachedStatePath = filePath;
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const migrated = parsed?.version !== STATE_VERSION;
        cachedState = validateLoadedState(parsed);
        const restarted = cachedState.runtimeInstanceId !== PROCESS_INSTANCE_ID;
        if (restarted) {
            for (const session of Object.values(cachedState.sessions)) {
                if (!session) continue;
                session.inFlightReads = 0;
                session.inFlightWrites = 0;
            }
            cachedState.runtimeInstanceId = PROCESS_INSTANCE_ID;
        }
        if (migrated || restarted) persistState(cachedState);
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            throw error;
        }
        cachedState = initialState();
        persistState(cachedState);
    }
    return cachedState;
}

function newPendingSyncFact(reason) {
    return { marker: crypto.randomUUID(), changedAt: Date.now(), reason };
}

function clone(value) {
    return structuredClone(value);
}

function exactPositiveInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function opaqueTextEqual(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false;
    const leftBytes = Buffer.from(left);
    const rightBytes = Buffer.from(right);
    return leftBytes.length === rightBytes.length && crypto.timingSafeEqual(leftBytes, rightBytes);
}

function cleanExpiredSnapshotGates(state, now = Date.now()) {
    let changed = false;
    for (const [handle, gate] of Object.entries(state.gates)) {
        if (gate?.kind === 'snapshot' && (!Number.isSafeInteger(gate.expiresAt) || gate.expiresAt <= now)) {
            delete state.gates[handle];
            changed = true;
        }
    }
    return changed;
}

async function mutateState(mutator, options = {}) {
    const run = stateQueue.then(async () => {
        const state = loadStateSync();
        const control = { persist: options.persist !== false };
        const result = await mutator(state, control);
        if (control.persist) persistState(state);
        return result;
    });
    stateQueue = run.catch(() => undefined);
    return run;
}

export function getStcontrolState() {
    return clone(loadStateSync());
}

/**
 * Return a durable, monotonically increasing registration-policy generation.
 * Only public policy material is fingerprinted; OAuth credentials must never
 * be passed to this function or written into adapter state.
 * @param {object} material Public registration policy material
 * @returns {Promise<number>}
 */
export function stcontrolRegistrationPolicyVersion(material) {
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex');
    return mutateState((state, control) => {
        if (state.registrationPolicy.fingerprint === fingerprint) {
            control.persist = false;
            return state.registrationPolicy.version;
        }
        if (state.registrationPolicy.version >= Number.MAX_SAFE_INTEGER) {
            throw new Error('Registration policy version exhausted');
        }
        state.registrationPolicy = {
            fingerprint,
            version: state.registrationPolicy.version + 1,
        };
        return state.registrationPolicy.version;
    });
}

export function resetStcontrolStateForTests() {
    cachedState = undefined;
    cachedStatePath = undefined;
    stateQueue = Promise.resolve();
}

// Hot reload: take over the state the previous server saved, as on a fresh start
// (the new runtime instance id resets its in-flight counters).
onActivate(() => {
    cachedState = undefined;
    cachedStatePath = undefined;
});

// Keep adapter durability data outside node-persist's record namespace. Move
// the early WIP location before node-persist can interpret it as an account.
if (globalThis.DATA_ROOT) migrateLegacyStateFile();

function isLoopbackAddress(address) {
    if (!address) return false;
    const normalized = address.startsWith('::ffff:') ? address.slice(7) : address;
    if (normalized === '::1' || normalized === 'localhost') return true;
    if (net.isIPv4(normalized)) return normalized.startsWith('127.');
    return false;
}

export function encodeStcontrolRequestBody(body) {
    // Match Go encoding/json's security escapes. Replacing only literal JSON
    // characters cannot alter an already escaped backslash sequence.
    return JSON.stringify(body ?? {})
        .replaceAll('&', '\\u0026')
        .replaceAll('<', '\\u003c')
        .replaceAll('>', '\\u003e')
        .replaceAll('\u2028', '\\u2028')
        .replaceAll('\u2029', '\\u2029');
}

function canonicalRequestBody(body) {
    return Buffer.from(encodeStcontrolRequestBody(body), 'utf8');
}

export function signStcontrolRequest(psk, method, requestPath, timestamp, nonce, body) {
    const bodyHash = crypto.createHash('sha256').update(canonicalRequestBody(body)).digest('hex');
    const canonical = `${method}\n${requestPath}\n${timestamp}\n${nonce}\n${bodyHash}`;
    return crypto.createHmac('sha256', psk).update(canonical).digest('hex');
}

function safeEqualHex(left, right) {
    if (!/^[a-f0-9]{64}$/i.test(left || '') || !/^[a-f0-9]{64}$/i.test(right || '')) return false;
    const leftBytes = Buffer.from(left, 'hex');
    const rightBytes = Buffer.from(right, 'hex');
    return leftBytes.length === rightBytes.length && crypto.timingSafeEqual(leftBytes, rightBytes);
}

async function consumeRequestNonce(nonce) {
    const digest = crypto.createHash('sha256').update(nonce).digest('hex');
    return mutateState(state => {
        const now = Math.floor(Date.now() / 1000);
        const cutoff = now - CLOCK_SKEW_SECONDS;
        state.nonces = state.nonces.filter(item => Number(item.timestamp) >= cutoff);
        if (state.nonces.some(item => item.digest === digest)) return false;
        if (state.nonces.length >= MAX_NONCES) return false;
        state.nonces.push({ digest, timestamp: now });
        return true;
    });
}

/**
 * Authenticate an Agent-to-adapter request after the global JSON parser. The
 * Agent uses Go encoding/json. encodeStcontrolRequestBody reproduces those
 * security escapes from the globally parsed, bounded protocol object.
 * @param {import('express').Request} request
 * @param {import('express').Response} response
 * @param {import('express').NextFunction} next
 */
export async function requireStcontrolAgent(request, response, next) {
    if (!isStcontrolEnabled()) return response.sendStatus(404);
    if (!isLoopbackAddress(request.socket?.remoteAddress)) return response.sendStatus(403);
    const psk = getAgentPsk();
    const configuredNodeId = getNodeId();
    const nodeId = Number(request.get('X-Agent-Id'));
    const timestampText = request.get('X-Timestamp') || '';
    const timestamp = Number(timestampText);
    const nonce = request.get('X-Nonce') || '';
    const signature = request.get('X-Signature') || '';
    const now = Math.floor(Date.now() / 1000);
    if (!psk || !Number.isSafeInteger(configuredNodeId) || configuredNodeId <= 0 || nodeId !== configuredNodeId ||
        !Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > CLOCK_SKEW_SECONDS ||
        !/^[a-f0-9]{32}$/i.test(nonce)) {
        return response.sendStatus(401);
    }
    // Express trims request.url/request.path while a router.use mount is being
    // dispatched. The Agent signs the original absolute path, so verify that
    // exact path rather than the router-relative suffix.
    const signedPath = String(request.originalUrl || request.path).split('?', 1)[0];
    const expected = signStcontrolRequest(psk, request.method, signedPath, timestampText, nonce, request.body);
    if (!safeEqualHex(expected, signature) || !await consumeRequestNonce(nonce)) {
        return response.sendStatus(401);
    }
    return next();
}

function cleanExpiredSessions(state, now = Date.now()) {
    const { sessionIdleMs } = getStcontrolActivityPolicy();
    let changed = false;
    for (const [sessionId, session] of Object.entries(state.sessions)) {
        if (!session) {
            delete state.sessions[sessionId];
            changed = true;
            continue;
        }
        if (session.loggedOutAt) {
            if (now - Number(session.loggedOutAt) > sessionIdleMs) {
                delete state.sessions[sessionId];
                changed = true;
            }
            continue;
        }
        const inFlight = Number(session?.inFlightReads || 0) + Number(session?.inFlightWrites || 0);
        if (inFlight === 0 && now - Number(session.lastSeenAt || 0) > sessionIdleMs) {
            // Keep an ended tombstone for one more idle window so the Agent
            // and Controller can durably observe the transition. The exact
            // local writer lease is revoked in the same atomic state write.
            session.loggedOutAt = now;
            session.inFlightReads = 0;
            session.inFlightWrites = 0;
            if (state.leases[session.handle]?.sessionId === sessionId) delete state.leases[session.handle];
            changed = true;
        }
    }
    return changed;
}

export function getStcontrolModeStatus() {
    const state = loadStateSync();
    if (cleanExpiredSessions(state)) persistState(state);
    const activeIndependentSessions = Object.values(state.sessions)
        .filter(session => session?.loginMode === STCONTROL_MODES.INDEPENDENT && !session.loggedOutAt).length;
    return {
        mode: state.mode,
        modeGeneration: state.modeGeneration,
        controllerGeneration: state.controllerGeneration,
        activeIndependentSessions,
        pendingUserSyncs: Object.keys(state.pendingSyncUsers).length,
    };
}

const ALLOWED_TRANSITIONS = Object.freeze({
    [STCONTROL_MODES.MANAGED]: new Set([STCONTROL_MODES.MANAGED, STCONTROL_MODES.UNREACHABLE, STCONTROL_MODES.INDEPENDENT]),
    [STCONTROL_MODES.UNREACHABLE]: new Set([STCONTROL_MODES.UNREACHABLE, STCONTROL_MODES.MANAGED, STCONTROL_MODES.INDEPENDENT]),
    [STCONTROL_MODES.INDEPENDENT]: new Set([STCONTROL_MODES.INDEPENDENT, STCONTROL_MODES.DRAINING]),
    [STCONTROL_MODES.DRAINING]: new Set([STCONTROL_MODES.DRAINING, STCONTROL_MODES.MANAGED]),
});

export async function applyStcontrolMode(input) {
    if (!input || !VALID_MODES.has(input.mode) || !Number.isSafeInteger(input.mode_generation) || input.mode_generation < 1 ||
        !Number.isSafeInteger(input.controller_generation) || input.controller_generation < 1 ||
        typeof input.reason_code !== 'string' || input.reason_code.length > 128) {
        throw new TypeError('Invalid control mode request');
    }
    return mutateState(state => {
        cleanExpiredSessions(state);
        if (input.controller_generation < state.controllerGeneration || input.mode_generation < state.modeGeneration) {
            throw new Error('Control mode generation rollback');
        }
        if (input.mode_generation === state.modeGeneration && input.mode !== state.mode) {
            throw new Error('Control mode generation reuse');
        }
        if (!ALLOWED_TRANSITIONS[state.mode]?.has(input.mode)) {
            throw new Error('Invalid control mode transition');
        }
        if (state.mode === STCONTROL_MODES.DRAINING && input.mode === STCONTROL_MODES.MANAGED) {
            const status = getModeStatusFromState(state);
            if (status.activeIndependentSessions > 0 || status.pendingUserSyncs > 0) {
                throw new Error('Independent reconciliation incomplete');
            }
        }
        if (input.mode_generation > state.modeGeneration) {
            if (input.mode === STCONTROL_MODES.INDEPENDENT) {
                // A browser authenticated before the outage must not remain a
                // managed writer after its Controller lease can no longer be
                // renewed. Clear every managed lease immediately, but do not
                // convert sessions here: each next request must prove the
                // same cross-Agent ownership quorum as a fresh native login.
                state.leases = {};
            }
            if (input.mode === STCONTROL_MODES.DRAINING) {
                for (const session of Object.values(state.sessions)) {
                    if (session?.loginMode === STCONTROL_MODES.INDEPENDENT && session.handle) {
                        state.pendingSyncUsers[session.handle] ??= newPendingSyncFact('independent_session');
                    }
                }
            }
            state.mode = input.mode;
            state.modeGeneration = input.mode_generation;
            state.reasonCode = input.reason_code;
            state.changedAt = input.changed_at || new Date().toISOString();
        }
        state.controllerGeneration = Math.max(state.controllerGeneration, input.controller_generation);
        const status = getModeStatusFromState(state);
        return {
            ok: true,
            applied_mode: state.mode,
            mode_generation: state.modeGeneration,
            active_independent_sessions: status.activeIndependentSessions,
            pending_user_syncs: status.pendingUserSyncs,
        };
    });
}

function getModeStatusFromState(state) {
    cleanExpiredSessions(state);
    return {
        activeIndependentSessions: Object.values(state.sessions)
            .filter(session => session?.loginMode === STCONTROL_MODES.INDEPENDENT && !session.loggedOutAt).length,
        pendingUserSyncs: Object.keys(state.pendingSyncUsers).length,
    };
}

async function callStcontrolAgent(requestPath, body, timeoutMs = 10_000) {
    let base;
    try {
        base = new URL(getStcontrolAgentUrl());
    } catch {
        throw new Error('invalid_agent_url');
    }
    if (base.username || base.password || base.search || base.hash ||
        (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
        throw new Error('invalid_agent_url');
    }
    const psk = getAgentPsk();
    const nodeId = getNodeId();
    if (!psk || !Number.isSafeInteger(nodeId) || nodeId <= 0) throw new Error('node_identity_unavailable');
    const payload = encodeStcontrolRequestBody(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const target = new URL(requestPath, `${base.toString().replace(/\/+$/, '')}/`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const result = await fetch(target, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Agent-Id': String(nodeId),
                'X-Timestamp': timestamp,
                'X-Nonce': nonce,
                'X-Signature': signStcontrolRequest(psk, 'POST', requestPath, timestamp, nonce, body),
            },
            body: payload,
            redirect: 'manual',
            signal: controller.signal,
        });
        const contentLength = Number(result.headers.get('content-length') || 0);
        if (contentLength > 16 * 1024) throw new Error('agent_response_too_large');
        const text = await result.text();
        if (Buffer.byteLength(text) > 16 * 1024) throw new Error('agent_response_too_large');
        let response;
        try {
            response = JSON.parse(text);
        } catch {
            throw new Error('invalid_agent_response');
        }
        if (!result.ok || result.status >= 300) throw new Error(response?.code || 'agent_request_failed');
        return response;
    } finally {
        clearTimeout(timeout);
    }
}

async function resolveActivityOwnership(handle) {
    try {
        const result = await callStcontrolAgent('/agent/activity-ownership/v1/resolve', { handle });
        if (!result || typeof result.decision !== 'string' || typeof result.reason_code !== 'string' ||
            result.claim_id !== undefined && !/^[a-f0-9]{64}$/i.test(result.claim_id)) {
            return { ok: false, decision: 'unavailable', reason_code: 'invalid_agent_response' };
        }
        return result;
    } catch {
        return { ok: false, decision: 'unavailable', reason_code: 'ownership_quorum_unavailable' };
    }
}

export async function canUseNativeLogin(handle) {
    if (!isStcontrolEnabled()) return { allowed: true };
    const state = loadStateSync();
    if (state.mode !== STCONTROL_MODES.INDEPENDENT) {
        return { allowed: false, code: state.mode === STCONTROL_MODES.MANAGED ? 'managed_login_required' : 'controller_unavailable' };
    }
    const ownership = await resolveActivityOwnership(handle);
    if (ownership.ok && ownership.decision === 'automatic') return { allowed: true, independent: true };
    if (ownership.ok && ownership.decision === 'owner_available') return { allowed: false, code: 'not_last_active_node' };
    if (ownership.ok && ownership.decision === 'takeover_required') {
        return { allowed: false, code: 'last_active_node_unavailable_confirmation_required' };
    }
    return { allowed: false, code: 'activity_ownership_unavailable' };
}

function cleanTakeoverChallenges(state, now = Date.now()) {
    for (const [digest, challenge] of Object.entries(state.takeoverChallenges)) {
        if (!challenge || Number(challenge.expiresAt) <= now) delete state.takeoverChallenges[digest];
    }
}

async function issueTakeoverChallenge(handle, parentClaimId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const digest = crypto.createHash('sha256').update(token).digest('hex');
    const operationId = crypto.randomUUID();
    await mutateState(state => {
        cleanTakeoverChallenges(state);
        const entries = Object.entries(state.takeoverChallenges);
        if (entries.length >= MAX_TAKEOVER_CHALLENGES) {
            entries.sort((left, right) => Number(left[1]?.expiresAt || 0) - Number(right[1]?.expiresAt || 0));
            delete state.takeoverChallenges[entries[0][0]];
        }
        state.takeoverChallenges[digest] = {
            handle,
            parentClaimId,
            operationId,
            expiresAt: Date.now() + TAKEOVER_CHALLENGE_TTL_MS,
        };
    });
    return token;
}

async function loadTakeoverChallenge(token, handle, parentClaimId) {
    if (typeof token !== 'string' || token.length < 32 || token.length > 128) return null;
    const digest = crypto.createHash('sha256').update(token).digest('hex');
    const state = loadStateSync();
    cleanTakeoverChallenges(state);
    const challenge = state.takeoverChallenges[digest];
    if (!challenge || challenge.handle !== handle || challenge.parentClaimId !== parentClaimId ||
        Number(challenge.expiresAt) <= Date.now()) return null;
    return { digest, ...challenge };
}

export async function authorizeIndependentLogin(handle, takeover = {}) {
    if (!isStcontrolEnabled()) return { allowed: true };
    if (loadStateSync().mode !== STCONTROL_MODES.INDEPENDENT) {
        return { allowed: false, code: 'controller_unavailable' };
    }
    const ownership = await resolveActivityOwnership(handle);
    if (ownership.ok && ownership.decision === 'automatic') {
        return { allowed: true, independent: true };
    }
    if (ownership.ok && ownership.decision === 'owner_available') {
        return { allowed: false, code: 'not_last_active_node', error: '请返回该用户最后活动的节点登录' };
    }
    if (!ownership.ok || ownership.decision !== 'takeover_required' || !ownership.claim_id) {
        return { allowed: false, code: 'activity_ownership_unavailable', error: '无法取得跨节点活动归属法定数，请稍后重试' };
    }
    if (takeover.confirm !== true) {
        const challenge = await issueTakeoverChallenge(handle, ownership.claim_id);
        return {
            allowed: false,
            code: 'last_active_node_unavailable_confirmation_required',
            error: '最后活动节点不可用。接管可能丢失尚未同步的数据，并可能在恢复后产生需要人工处理的冲突。',
            takeover_challenge: challenge,
        };
    }
    const challenge = await loadTakeoverChallenge(takeover.challenge, handle, ownership.claim_id);
    if (!challenge) {
        return { allowed: false, code: 'takeover_challenge_invalid', error: '接管确认已失效，请重新确认风险' };
    }
    let committed;
    try {
        committed = await callStcontrolAgent('/agent/activity-ownership/v1/takeover', {
            handle,
            parent_claim_id: ownership.claim_id,
            operation_id: challenge.operationId,
        });
    } catch {
        return { allowed: false, code: 'takeover_quorum_unavailable', error: '接管未获得同伴法定数，未开放写入' };
    }
    if (!committed?.ok || committed.decision !== 'takeover_committed' ||
        !/^[a-f0-9]{64}$/i.test(committed.claim_id || '')) {
        return { allowed: false, code: 'takeover_quorum_unavailable', error: '接管未获得同伴法定数，未开放写入' };
    }
    await mutateState(state => {
        if (state.takeoverChallenges[challenge.digest]?.operationId === challenge.operationId) {
            delete state.takeoverChallenges[challenge.digest];
        }
    });
    return { allowed: true, independent: true, takeover: true };
}

function writeAccessError(response, code = 'managed_account_control') {
    return response.status(423).json({ error: '此节点的账号入口由统一总控管理', code });
}

export async function stcontrolPublicAccountGuard(request, response, next) {
    if (!isStcontrolEnabled()) return next();
    const routePath = request.path;
    if (routePath === '/login') {
        const state = loadStateSync();
        if (state.mode !== STCONTROL_MODES.INDEPENDENT) {
            const code = state.mode === STCONTROL_MODES.MANAGED ? 'managed_login_required' : 'controller_unavailable';
            return writeAccessError(response, code);
        }
        request.stcontrolIndependentLogin = true;
        return next();
    }
    const allowed = new Set(['/list', '/logout', '/heartbeat', '/registration-config', '/me']);
    if (allowed.has(routePath)) return next();
    // The signed feedback-form link only reads the signed-in user's name; the private router checks the session.
    if (routePath === '/feedback-link' && ['GET', 'HEAD'].includes(request.method)) return next();
    // Backups and resets are private routes mounted after login; let them through to it.
    if (isStcontrolBackupRequest(request) || isStcontrolUserDataReset(request)) return next();
    return writeAccessError(response);
}

export function stcontrolOAuthGuard(request, response, next) {
    if (!isStcontrolEnabled() || request.path === '/config') return next();
    return writeAccessError(response, 'managed_oauth_required');
}

/**
 * Backups only read and package the user's own data on this node; they never
 * change the account, so they stay available under the controller.
 * @param {import('express').Request} request
 * @returns {boolean}
 */
export function isStcontrolSafeBackupRequest(request) {
    if (request.method === 'POST') return /^\/backup(?:\/start)?$/.test(request.path);
    if (request.method === 'DELETE') return /^\/backup\/[^/]+$/.test(request.path);
    return false;
}

/**
 * Any backup request: the safe actions above plus reading estimates, job status and downloads.
 * @param {import('express').Request} request
 * @returns {boolean}
 */
function isStcontrolBackupRequest(request) {
    if (['GET', 'HEAD'].includes(request.method)) return /^\/backup\/(?:estimate|status\/[^/]+|download\/[^/]+)$/.test(request.path);
    return isStcontrolSafeBackupRequest(request);
}

/**
 * Resetting the user's settings or all of the user's data (user settings → reset) only rewrites
 * the user's own files on this node, like any other write; the account itself stays as the
 * Controller knows it. Writes still need the user's current lease (stcontrolRequestTracker).
 * Only while the Controller runs the node: during an outage a wipe waits like account changes.
 * @param {import('express').Request} request
 * @returns {boolean}
 */
function isStcontrolUserDataReset(request) {
    return request.method === 'POST' && ['/reset-settings', '/reset-step2'].includes(request.path) &&
        loadStateSync().mode === STCONTROL_MODES.MANAGED;
}

export function stcontrolPrivateAccountGuard(request, response, next) {
    if (!isStcontrolEnabled()) return next();
    if (request.path === '/logout' || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next();
    if (isStcontrolSafeBackupRequest(request) || isStcontrolUserDataReset(request)) return next();
    return writeAccessError(response, 'managed_account_mutation');
}

export function stcontrolAdminAccountGuard(request, response, next) {
    if (!isStcontrolEnabled() || ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ||
        ['/get', '/storage-size', '/slugify'].includes(request.path)) return next();
    return writeAccessError(response, 'managed_administrator_mutation');
}

function staleSessionFailure() {
    return {
        status: 409,
        body: { error: '当前页面会话已过期，请重新登录', code: 'stale_writer_session' },
    };
}

function staleManagedLeaseFailure() {
    return {
        status: 409,
        body: { error: '当前页面的写入租约已失效，请重新登录', code: 'stale_writer_session' },
    };
}

function gateFailure(gate) {
    if (gate?.kind === 'data_fault') {
        return {
            status: 423,
            retryAfter: '2',
            body: { error: '检测到用户数据异常，写入已冻结，请从控制面板恢复', code: 'user_data_frozen' },
        };
    }
    return {
        status: 423,
        retryAfter: '2',
        body: { error: '用户数据正在生成一致性快照，请稍后重试', code: 'user_quiescing' },
    };
}

function ownershipFailure(code = 'activity_ownership_unavailable') {
    return {
        status: 423,
        body: { error: '无法证明此节点拥有该用户的灾难写权', code },
    };
}

function drainingFailure() {
    return {
        status: 423,
        body: { error: '独立模式数据正在对账，请重新登录', code: 'independent_reconciliation_required' },
    };
}

function applyTrackerFailure(response, failure) {
    if (failure.retryAfter && typeof response.set === 'function') {
        response.set('Retry-After', failure.retryAfter);
    }
    return response.status(failure.status).json(failure.body);
}

function leaseMatchesEnvelope(lease, envelope, now = Date.now()) {
    return Boolean(lease) &&
        lease.sessionId === envelope.sessionId &&
        lease.activityEpoch === envelope.activityEpoch &&
        lease.controllerGeneration === envelope.controllerGeneration &&
        Number.isSafeInteger(lease.leaseExpiresAt) &&
        lease.leaseExpiresAt > now + ACTIVITY_LEASE_FENCE_MARGIN_MS;
}

function getSessionCheckpointIntervalMs() {
    const { sessionIdleMs } = getStcontrolActivityPolicy();
    return Math.min(MAX_SESSION_ACTIVITY_CHECKPOINT_MS, Math.max(MIN_HEARTBEAT_MS, Math.floor(sessionIdleMs / 3)));
}

function getLastSessionCheckpointAt(session) {
    const checkpointAt = Number(session?.lastCheckpointAt || 0);
    if (checkpointAt > 0) return checkpointAt;
    return Math.max(
        Number(session?.lastSeenAt || 0),
        Number(session?.lastPageAt || 0),
        Number(session?.lastRequestAt || 0),
    );
}

function shouldPersistSessionCheckpoint(session, now) {
    return now - getLastSessionCheckpointAt(session) >= getSessionCheckpointIntervalMs();
}

function updateSessionActivity(session, control, now, options = {}) {
    const persistCheckpoint = shouldPersistSessionCheckpoint(session, now);
    session.lastSeenAt = now;
    session.lastRequestAt = now;
    if (options.page) session.lastPageAt = now;
    if (persistCheckpoint) {
        session.lastCheckpointAt = now;
        control.persist = true;
    }
}

function validActivityLeaseConfirmation(confirmation, options = {}) {
    const allowExpired = Boolean(options.allowExpired);
    const allowMissingConfirmedAt = Boolean(options.allowMissingConfirmedAt);
    const confirmedAt = confirmation?.confirmedAt ?? confirmation?.confirmed_at;
    return Boolean(confirmation) && typeof confirmation.handle === 'string' &&
        confirmation.handle.length > 0 && confirmation.handle.length <= 128 &&
        UUID_PATTERN.test(confirmation.sessionId ?? confirmation.session_id ?? '') &&
        Number.isSafeInteger(confirmation.activityEpoch ?? confirmation.activity_epoch) &&
        Number(confirmation.activityEpoch ?? confirmation.activity_epoch) > 0 &&
        Number.isSafeInteger(confirmation.controllerGeneration ?? confirmation.controller_generation) &&
        Number(confirmation.controllerGeneration ?? confirmation.controller_generation) > 0 &&
        (allowMissingConfirmedAt || Number.isSafeInteger(confirmedAt) && Number(confirmedAt) >= 0) &&
        Number.isSafeInteger(confirmation.leaseExpiresAt ?? confirmation.lease_expires_at) &&
        (allowExpired
            ? Number(confirmation.leaseExpiresAt ?? confirmation.lease_expires_at) >= 0
            : Number(confirmation.leaseExpiresAt ?? confirmation.lease_expires_at) > 0);
}

/**
 * Atomically replace the managed-writer confirmation snapshot delivered by the
 * node-local Agent. A missing or mismatched lease is revoked; a delayed
 * snapshot can never restore an older deadline or activity generation.
 */
export async function applyStcontrolActivityLeaseConfirmations(input) {
    if (!input || !Number.isSafeInteger(input.controller_generation) || input.controller_generation < 1 ||
        !Number.isSafeInteger(input.confirmed_at) || input.confirmed_at < 1 ||
        input.confirmed_at > Date.now() + CLOCK_SKEW_SECONDS * 1000 ||
        !Array.isArray(input.leases) || input.leases.length > MAX_ACTIVITY_LEASE_CONFIRMATIONS) {
        throw new TypeError('Invalid activity lease confirmation snapshot');
    }
    const seenHandles = new Set();
    const normalized = input.leases.map(confirmation => {
        if (!validActivityLeaseConfirmation(confirmation, { allowMissingConfirmedAt: true }) ||
            confirmation.controller_generation !== input.controller_generation ||
            confirmation.lease_expires_at <= input.confirmed_at ||
            confirmation.lease_expires_at > input.confirmed_at + MAX_ACTIVITY_LEASE_MS + CLOCK_SKEW_SECONDS * 1000 ||
            seenHandles.has(confirmation.handle)) {
            throw new TypeError('Invalid activity lease confirmation');
        }
        seenHandles.add(confirmation.handle);
        return {
            handle: confirmation.handle,
            sessionId: confirmation.session_id,
            activityEpoch: confirmation.activity_epoch,
            controllerGeneration: confirmation.controller_generation,
            leaseExpiresAt: confirmation.lease_expires_at,
        };
    });
    return mutateState(state => {
        if (input.controller_generation < state.controllerGeneration || input.confirmed_at < state.leaseConfirmationAt) {
            throw new Error('Activity lease confirmation rollback');
        }
        const exact = new Map(normalized.map(confirmation => [confirmation.handle, confirmation]));
        let appliedLeases = 0;
        for (const [handle, lease] of Object.entries(state.leases)) {
            if (lease.confirmedAt > input.confirmed_at) continue;
            // Granted on this node after the Agent read the sessions this snapshot answers: the Controller
            // could not see it yet (the Agent's clock is this machine's). The next snapshot decides it.
            if (Number(lease.registeredAt || 0) > input.confirmed_at) continue;
            const confirmation = exact.get(handle);
            if (!confirmation || lease.sessionId !== confirmation.sessionId ||
                lease.activityEpoch !== confirmation.activityEpoch ||
                lease.controllerGeneration !== confirmation.controllerGeneration) {
                delete state.leases[handle];
                continue;
            }
            lease.leaseExpiresAt = confirmation.leaseExpiresAt;
            lease.confirmedAt = input.confirmed_at;
            appliedLeases += 1;
        }
        state.controllerGeneration = Math.max(state.controllerGeneration, input.controller_generation);
        state.leaseConfirmationAt = input.confirmed_at;
        return { ok: true, confirmed_at: input.confirmed_at, applied_leases: appliedLeases };
    });
}

export async function registerStcontrolSession(request, claims, loginMode = STCONTROL_MODES.MANAGED) {
    if (!request.session || !claims?.handle) throw new Error('Session unavailable');
    if (loginMode === STCONTROL_MODES.MANAGED && (!validActivityLeaseConfirmation({
        handle: claims.handle,
        session_id: claims.session_id,
        activity_epoch: claims.activity_epoch,
        controller_generation: claims.controller_generation,
        confirmed_at: claims.lease_confirmed_at,
        lease_expires_at: claims.lease_expires_at,
    }) || claims.lease_expires_at <= claims.lease_confirmed_at ||
        claims.lease_expires_at > claims.lease_confirmed_at + MAX_ACTIVITY_LEASE_MS + CLOCK_SKEW_SECONDS * 1000)) {
        throw new TypeError('Invalid managed activity lease');
    }
    const sessionId = claims.session_id || crypto.randomUUID();
    request.session.stcontrol = {
        sessionId,
        loginMode,
        activityEpoch: Number(claims.activity_epoch || 0),
        controllerGeneration: Number(claims.controller_generation || 0),
    };
    await mutateState(state => {
        const now = Date.now();
        state.sessions[sessionId] = {
            handle: claims.handle,
            loginMode,
            activityEpoch: Number(claims.activity_epoch || 0),
            controllerGeneration: Number(claims.controller_generation || 0),
            lastSeenAt: now,
            lastPageAt: now,
            lastRequestAt: now,
            lastCheckpointAt: now,
            inFlightReads: 0,
            inFlightWrites: 0,
        };
        state.controllerGeneration = Math.max(state.controllerGeneration, Number(claims.controller_generation || 0));
        if (loginMode === STCONTROL_MODES.MANAGED) {
            state.leases[claims.handle] = {
                sessionId,
                activityEpoch: Number(claims.activity_epoch || 0),
                controllerGeneration: Number(claims.controller_generation || 0),
                leaseExpiresAt: Number(claims.lease_expires_at || 0),
                confirmedAt: Number(claims.lease_confirmed_at || 0),
                registeredAt: now,
            };
        }
    });
}

export async function registerIndependentSession(request, handle) {
    return registerStcontrolSession(request, { handle }, STCONTROL_MODES.INDEPENDENT);
}

export async function noteStcontrolLogout(request) {
    const sessionId = request.session?.stcontrol?.sessionId;
    if (!sessionId || !isStcontrolEnabled()) return;
    await mutateState(state => {
        const session = state.sessions[sessionId];
        if (!session) return;
        const now = Date.now();
        session.loggedOutAt = now;
        session.lastSeenAt = now;
        session.lastRequestAt = now;
        session.lastCheckpointAt = now;
        session.inFlightReads = 0;
        session.inFlightWrites = 0;
        if (state.leases[session.handle]?.sessionId === sessionId) delete state.leases[session.handle];
    });
}

export async function noteStcontrolPageHeartbeat(request) {
    const sessionId = request.session?.stcontrol?.sessionId;
    if (!sessionId || !isStcontrolEnabled()) return false;
    return mutateState((state, control) => {
        const changed = cleanExpiredSessions(state);
        control.persist = changed;
        const session = state.sessions[sessionId];
        if (!session || session.loggedOutAt) return false;
        const now = Date.now();
        updateSessionActivity(session, control, now, { page: true });
        return true;
    }, { persist: false });
}

const STCONTROL_READ_ONLY_POST_PATHS = new Set([
    '/api/settings/get',
    // Leaderboard settings live in the site's leaderboard file, not in the user's data.
    '/api/leaderboard/me',
    '/api/leaderboard/admin/ban',
    '/api/leaderboard/admin/reset-choice',
    '/api/leaderboard/me/emoji',
    '/api/leaderboard/admin/clear-emoji',
    '/api/leaderboard/admin/test',
    // Commands to open pages are not user data either.
    '/api/live/send',
    '/api/live/cancel',
]);

function isStcontrolWriteRequest(request) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return false;
    return !(request.method === 'POST' && STCONTROL_READ_ONLY_POST_PATHS.has(request.path));
}

export async function stcontrolRequestTracker(request, response, next) {
    if (!isStcontrolEnabled() || !request.user?.profile?.handle) return next();
    if (request.session?.stcontrolAdmin) return next();
    const handle = request.user.profile.handle;
    const preProofEnvelope = request.session?.stcontrol?.sessionId ? request.session.stcontrol : null;
    const isWrite = isStcontrolWriteRequest(request);
    const preProofState = loadStateSync();
    const preProofSession = preProofEnvelope ? preProofState?.sessions?.[preProofEnvelope.sessionId] : null;
    let ownershipProof = null;
    if (preProofState?.mode === STCONTROL_MODES.INDEPENDENT &&
        (!preProofEnvelope || (preProofSession && !preProofSession.loggedOutAt &&
            preProofSession.handle === handle &&
            preProofSession.loginMode !== STCONTROL_MODES.INDEPENDENT))) {
        const ownership = await canUseNativeLogin(handle);
        ownershipProof = {
            allowed: Boolean(ownership.allowed),
            code: ownership.code || 'activity_ownership_unavailable',
            modeGeneration: preProofState.modeGeneration,
            controllerGeneration: preProofState.controllerGeneration,
        };
    }
    const admission = await mutateState((current, control) => {
        const now = Date.now();
        const sessionsChanged = cleanExpiredSessions(current, now);
        const gatesChanged = cleanExpiredSnapshotGates(current, now);
        control.persist = sessionsChanged || gatesChanged;
        let envelope = request.session?.stcontrol?.sessionId ? request.session.stcontrol : null;
        let knownSession = envelope ? current.sessions[envelope.sessionId] : null;
        if (!envelope) {
            if (current.mode !== STCONTROL_MODES.INDEPENDENT || !request.session) {
                return { failure: staleSessionFailure() };
            }
            if (!ownershipProof?.allowed ||
                ownershipProof.modeGeneration !== current.modeGeneration ||
                ownershipProof.controllerGeneration !== current.controllerGeneration) {
                return { failure: ownershipFailure(ownershipProof?.allowed ? 'activity_ownership_stale' : ownershipProof?.code) };
            }
            const sessionId = crypto.randomUUID();
            envelope = {
                sessionId,
                loginMode: STCONTROL_MODES.INDEPENDENT,
                activityEpoch: 0,
                controllerGeneration: current.controllerGeneration,
            };
            request.session.stcontrol = envelope;
            knownSession = {
                handle,
                loginMode: STCONTROL_MODES.INDEPENDENT,
                activityEpoch: 0,
                controllerGeneration: current.controllerGeneration,
                lastSeenAt: now,
                lastPageAt: now,
                lastRequestAt: now,
                lastCheckpointAt: now,
                inFlightReads: 0,
                inFlightWrites: 0,
            };
            current.sessions[sessionId] = knownSession;
            control.persist = true;
        }
        if (!knownSession || knownSession.loggedOutAt || knownSession.handle !== handle) {
            return { failure: staleSessionFailure() };
        }
        const durableMode = knownSession?.loginMode;
        if (envelope.loginMode === STCONTROL_MODES.INDEPENDENT && durableMode !== STCONTROL_MODES.INDEPENDENT) {
            return { failure: staleSessionFailure() };
        }
        const promotingToIndependent = current.mode === STCONTROL_MODES.INDEPENDENT && durableMode !== STCONTROL_MODES.INDEPENDENT;
        if (!promotingToIndependent) {
            envelope.loginMode = durableMode;
            envelope.activityEpoch = Number(knownSession.activityEpoch || 0);
            envelope.controllerGeneration = Number(knownSession.controllerGeneration || current.controllerGeneration);
        }
        if (current.mode === STCONTROL_MODES.DRAINING) {
            if (durableMode !== STCONTROL_MODES.INDEPENDENT) return { failure: drainingFailure() };
            envelope.loginMode = STCONTROL_MODES.INDEPENDENT;
            envelope.activityEpoch = 0;
            envelope.controllerGeneration = Number(knownSession.controllerGeneration || current.controllerGeneration);
        } else if (promotingToIndependent) {
            if (!ownershipProof?.allowed ||
                ownershipProof.modeGeneration !== current.modeGeneration ||
                ownershipProof.controllerGeneration !== current.controllerGeneration) {
                return { failure: ownershipFailure(ownershipProof?.allowed ? 'activity_ownership_stale' : ownershipProof?.code) };
            }
            knownSession.loginMode = STCONTROL_MODES.INDEPENDENT;
            knownSession.activityEpoch = 0;
            knownSession.controllerGeneration = current.controllerGeneration;
            envelope.loginMode = STCONTROL_MODES.INDEPENDENT;
            envelope.activityEpoch = 0;
            envelope.controllerGeneration = current.controllerGeneration;
            control.persist = true;
        }
        const gate = current.gates[handle];
        if (gate && isWrite && !request.path.startsWith(INTERNAL_PATH_PREFIX)) {
            return { failure: gateFailure(gate) };
        }
        if (current.mode === STCONTROL_MODES.MANAGED && isWrite && envelope.loginMode === STCONTROL_MODES.INDEPENDENT) {
            return { failure: staleManagedLeaseFailure() };
        }
        const lease = current.leases[handle];
        if (isWrite && envelope.loginMode === STCONTROL_MODES.MANAGED && !leaseMatchesEnvelope(lease, envelope, now)) {
            return { failure: staleManagedLeaseFailure() };
        }
        const session = knownSession;
        session.handle = handle;
        session.loginMode = envelope.loginMode;
        session.activityEpoch = envelope.activityEpoch;
        session.controllerGeneration = envelope.controllerGeneration;
        updateSessionActivity(session, control, now, { page: request.path === '/api/users/heartbeat' });
        if (isWrite) session.inFlightWrites += 1;
        else session.inFlightReads += 1;
        current.sessions[envelope.sessionId] = session;
        if (isWrite && session.loginMode === STCONTROL_MODES.INDEPENDENT) {
            if (!current.pendingSyncUsers[handle]) {
                current.pendingSyncUsers[handle] = { marker: crypto.randomUUID(), changedAt: now, reason: 'independent_write' };
                control.persist = true;
            }
        }
        return { envelope };
    }, { persist: false });
    if (admission.failure) {
        return applyTrackerFailure(response, admission.failure);
    }
    const envelope = admission.envelope;
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        void mutateState((current, control) => {
            const session = current.sessions[envelope.sessionId];
            if (!session) return;
            if (isWrite) session.inFlightWrites = Math.max(0, Number(session.inFlightWrites) - 1);
            else session.inFlightReads = Math.max(0, Number(session.inFlightReads) - 1);
            updateSessionActivity(session, control, Date.now());
        }, { persist: false }).catch(() => undefined);
    };
    response.once('finish', finish);
    response.once('close', finish);
    // A client that left while the request waited for the state queue has already closed the
    // response: no event comes any more, and the count would never go down (the session then
    // never expires and always reads as online to the Controller).
    if (response.writableEnded || response.destroyed || request.destroyed) finish();
    return next();
}

/**
 * Keeps a write request in flight after its response has been sent, for work
 * that continues in the background (restoring an uploaded backup). Snapshots
 * and handoffs wait for it exactly as they wait for a running request. Call it
 * before the response is sent, so the write never appears finished in between.
 * @param {import('express').Request} request Request that admitted the write
 * @returns {Promise<() => void>} Releases the write
 */
export async function holdStcontrolWrite(request) {
    const sessionId = request.session?.stcontrol?.sessionId;
    if (!isStcontrolEnabled() || !sessionId || request.session?.stcontrolAdmin) return () => undefined;
    const held = await mutateState(current => {
        const session = current.sessions[sessionId];
        if (!session || session.loggedOutAt) return false;
        session.inFlightWrites = Number(session.inFlightWrites || 0) + 1;
        return true;
    }, { persist: false });
    let released = !held;
    return () => {
        if (released) return;
        released = true;
        void mutateState((current, control) => {
            const session = current.sessions[sessionId];
            if (!session) return;
            session.inFlightWrites = Math.max(0, Number(session.inFlightWrites) - 1);
            updateSessionActivity(session, control, Date.now());
        }, { persist: false }).catch(() => undefined);
    };
}

export function getStcontrolSessionTelemetry() {
    const state = loadStateSync();
    const now = Date.now();
    if (cleanExpiredSessions(state, now)) persistState(state);
    const { sessionIdleMs } = getStcontrolActivityPolicy();
    const users = [];
    for (const [sessionId, session] of Object.entries(state.sessions)) {
        if (!session?.handle) continue;
        const hasPage = now - Number(session.lastPageAt || 0) <= sessionIdleMs;
        const hasRequest = now - Number(session.lastRequestAt || 0) <= sessionIdleMs;
        const inFlightReads = Number(session.inFlightReads || 0);
        const inFlightWrites = Number(session.inFlightWrites || 0);
        users.push({
            handle: session.handle,
            session_id: sessionId,
            activity_epoch: Number(session.activityEpoch || 0),
            controller_generation: Number(session.controllerGeneration || 0),
            login_mode: session.loginMode,
            ended: Boolean(session.loggedOutAt),
            is_online: !session.loggedOutAt && (hasPage || hasRequest || inFlightReads > 0 || inFlightWrites > 0),
            last_activity: Number(session.lastSeenAt || 0),
            last_page_heartbeat: Number(session.lastPageAt || 0),
            last_request: Number(session.lastRequestAt || 0),
            in_flight_reads: inFlightReads,
            in_flight_writes: inFlightWrites,
        });
    }
    return users;
}

export function getStcontrolPendingSyncUsers() {
    const state = loadStateSync();
    return Object.entries(state.pendingSyncUsers)
        .map(([handle, fact]) => ({
            handle,
            marker: fact.marker,
            changed_at: fact.changedAt,
            reason: fact.reason,
        }))
        .sort((left, right) => left.handle.localeCompare(right.handle));
}

export async function setUserWriteGate(handle, gate) {
    return mutateState(state => {
        if (gate) state.gates[handle] = gate;
        else delete state.gates[handle];
    });
}

function trimRecordedOperations(state) {
    const keys = Object.keys(state.operations);
    if (keys.length <= 5000) return;
    keys.sort((left, right) => String(state.operations[left].completedAt).localeCompare(String(state.operations[right].completedAt)));
    for (const oldKey of keys.slice(0, keys.length - 5000)) delete state.operations[oldKey];
}

/** Establish a snapshot gate without racing a concurrent data-fault freeze. */
export async function establishSnapshotWriteGate(handle, workflowId, snapshotId, activityEpoch) {
    return mutateState(state => {
        const now = Date.now();
        cleanExpiredSnapshotGates(state, now);
        const current = state.gates[handle];
        if (current) {
            if (current.kind === 'snapshot' && current.workflowId === workflowId && current.snapshotId === snapshotId &&
                current.activityEpoch === activityEpoch) {
                current.expiresAt = now + getStcontrolSnapshotGatePolicy().leaseMs;
                return { status: 'existing', gate: clone(current) };
            }
            return { status: 'write_gate_conflict' };
        }
        const gate = {
            kind: 'snapshot',
            workflowId,
            snapshotId,
            activityEpoch,
            freezeToken: crypto.randomBytes(32).toString('base64url'),
            createdAt: now,
            expiresAt: now + getStcontrolSnapshotGatePolicy().leaseMs,
        };
        state.gates[handle] = gate;
        return { status: 'created', gate: clone(gate) };
    });
}

export async function renewSnapshotWriteGate(handle, workflowId, snapshotId, activityEpoch, freezeToken) {
    return mutateState(state => {
        const now = Date.now();
        cleanExpiredSnapshotGates(state, now);
        const gate = state.gates[handle];
        if (!gate) return { status: 'snapshot_gate_expired' };
        if (gate.kind !== 'snapshot' || gate.workflowId !== workflowId || gate.snapshotId !== snapshotId ||
            gate.activityEpoch !== activityEpoch || !opaqueTextEqual(gate.freezeToken, freezeToken)) {
            return { status: 'snapshot_gate_mismatch' };
        }
        gate.expiresAt = now + getStcontrolSnapshotGatePolicy().leaseMs;
        return { status: 'renewed', gate: clone(gate) };
    });
}

export async function releaseSnapshotWriteGate(handle, workflowId, snapshotId, activityEpoch, freezeToken) {
    return mutateState(state => {
        const now = Date.now();
        cleanExpiredSnapshotGates(state, now);
        const gate = state.gates[handle];
        if (!gate) return { status: 'snapshot_gate_expired' };
        if (gate.kind !== 'snapshot' || gate.workflowId !== workflowId || gate.snapshotId !== snapshotId ||
            gate.activityEpoch !== activityEpoch || !opaqueTextEqual(gate.freezeToken, freezeToken)) {
            return { status: 'snapshot_gate_mismatch' };
        }
        delete state.gates[handle];
        return { status: 'released' };
    });
}

/**
 * Atomically establish the non-releasable local half of an authoritative
 * data-fault freeze. A fault id is globally bound to one handle and activity
 * epoch so a retried signed Agent command cannot silently change its scope.
 */
export async function establishUserDataFaultGate(handle, faultId, globalUserId, activityEpoch, options = {}) {
    return mutateState(state => {
        cleanExpiredSnapshotGates(state);
        if (!exactPositiveInteger(options.controllerGeneration) ||
            state.controllerGeneration !== options.controllerGeneration) {
            return { status: 'controller_generation_mismatch' };
        }
        const allowLegacyScopeAdoption = options.allowLegacyScopeAdoption === true;
        for (const [boundHandle, gate] of Object.entries(state.gates)) {
            if (gate?.kind !== 'data_fault' || gate.faultId !== faultId) continue;
            if (boundHandle === handle && gate.activityEpoch === activityEpoch) {
                if (exactPositiveInteger(gate.globalUserId) && gate.globalUserId === globalUserId) {
                    return { status: 'existing', gate: clone(gate) };
                }
                if (gate.legacyGlobalUserIdMissing === true && allowLegacyScopeAdoption) {
                    gate.globalUserId = globalUserId;
                    delete gate.legacyGlobalUserIdMissing;
                    return { status: 'existing', gate: clone(gate) };
                }
            }
            return { status: 'fault_id_conflict' };
        }

        const current = state.gates[handle];
        if (current) return { status: 'write_gate_conflict' };
        const gate = {
            kind: 'data_fault',
            faultId,
            globalUserId,
            activityEpoch,
            createdAt: Date.now(),
        };
        state.gates[handle] = gate;
        return { status: 'created', gate: clone(gate) };
    });
}

export async function releaseUserDataFaultGate(input, options = {}) {
    if (!UUID_PATTERN.test(input?.operationId || '')) throw new TypeError('Invalid operation id');
    const key = `data-fault-release:${input.operationId}`;
    const digest = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const previous = operationQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => mutateState(state => {
        const replay = state.operations[key];
        if (replay) {
            if (replay.digest !== digest) throw new Error('Operation id payload conflict');
            return clone(replay.result);
        }
        const releasedReceipt = () => ({
            ok: true,
            released: true,
            operation_id: input.operationId,
            fault_id: input.faultId,
            global_user_id: input.globalUserId,
            handle: input.handle,
            activity_epoch: input.activityEpoch,
            controller_generation: input.controllerGeneration,
        });
        let result;
        if (state.controllerGeneration !== input.controllerGeneration) {
            result = { status: 'controller_generation_mismatch' };
        } else {
            const gate = state.gates[input.handle];
            if (!gate) {
                // The node-local delete may have committed immediately before
                // Controller failover fenced the old completion. A new
                // generation uses a new operation id; accept it only when a
                // durable prior success proves the complete fault scope.
                const prior = state.releasedDataFaults[input.faultId];
                const previouslyReleased = prior?.globalUserId === input.globalUserId && prior.handle === input.handle &&
                    prior.activityEpoch === input.activityEpoch;
                result = previouslyReleased ? releasedReceipt() : { status: 'data_fault_gate_missing' };
            } else if (gate.kind !== 'data_fault' || gate.faultId !== input.faultId || gate.activityEpoch !== input.activityEpoch) {
                result = { status: 'data_fault_scope_mismatch' };
            } else if (exactPositiveInteger(gate.globalUserId)) {
                if (gate.globalUserId !== input.globalUserId) {
                    result = { status: 'data_fault_scope_mismatch' };
                } else {
                    delete state.gates[input.handle];
                    result = releasedReceipt();
                }
            } else if (gate.legacyGlobalUserIdMissing === true && options.allowLegacyGlobalUserIdMatch === true) {
                delete state.gates[input.handle];
                result = releasedReceipt();
            } else {
                result = { status: 'data_fault_scope_mismatch' };
            }
        }
        // Only a completed release is a durable idempotency result. A
        // generation mismatch can be transient while the adapter is applying
        // the matching control-mode heartbeat; caching that rejection would
        // make an exact Controller retry fail forever with the same operation.
        if (result?.ok === true && result.released === true) {
            state.releasedDataFaults[input.faultId] = {
                globalUserId: input.globalUserId,
                handle: input.handle,
                activityEpoch: input.activityEpoch,
                releasedAt: Date.now(),
            };
            state.operations[key] = { digest, result: clone(result), completedAt: new Date().toISOString() };
            trimRecordedOperations(state);
        }
        return clone(result);
    }));
    operationQueues.set(key, run);
    try {
        return await run;
    } finally {
        if (operationQueues.get(key) === run) operationQueues.delete(key);
    }
}

export function getUserWriteGate(handle) {
    return clone(loadStateSync().gates[handle] || null);
}

export async function markUserSynchronized(handle, marker) {
    return mutateState(state => {
        if (state.mode !== STCONTROL_MODES.DRAINING) throw new Error('Node is not draining independent sessions');
        const pending = state.pendingSyncUsers[handle];
        if (!pending || !UUID_PATTERN.test(marker || '') || pending.marker !== marker) {
            throw new Error('Pending synchronization marker changed');
        }
        const active = Object.values(state.sessions).some(session => session?.handle === handle &&
            session.loginMode === STCONTROL_MODES.INDEPENDENT && !session.loggedOutAt);
        if (active || state.gates[handle]) throw new Error('Independent user is still active or quiesced');
        delete state.pendingSyncUsers[handle];
        return { ok: true, handle, marker };
    });
}

export async function runIdempotentStcontrolOperation(kind, operationId, input, action) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId || '')) {
        throw new TypeError('Invalid operation id');
    }
    const key = `${kind}:${operationId}`;
    const digest = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const previous = operationQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
        const existing = loadStateSync().operations[key];
        if (existing) {
            if (existing.digest !== digest) throw new Error('Operation id payload conflict');
            return clone(existing.result);
        }
        const result = await action();
        await mutateState(state => {
            const replay = state.operations[key];
            if (replay && replay.digest !== digest) throw new Error('Operation id payload conflict');
            state.operations[key] = { digest, result: clone(result), completedAt: new Date().toISOString() };
            trimRecordedOperations(state);
        });
        return result;
    });
    operationQueues.set(key, run);
    try {
        return await run;
    } finally {
        if (operationQueues.get(key) === run) operationQueues.delete(key);
    }
}
