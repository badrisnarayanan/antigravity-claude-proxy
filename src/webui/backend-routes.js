/**
 * WebUI routes to choose the backend and manage the agy account.
 */

import { BACKENDS, getBackend, setBackend } from '../backend.js';
import { retire } from '../agy/index.js';
import {
    cancelLogin, finishLogin, getModelChoice, getQuota, getStatus, logout, startLogin, validateAgySettings
} from '../agy/account.js';
import { config, saveConfig } from '../config.js';
import { logger } from '../utils/logger.js';

// Answer with what `handler` returns, or with its error.
const reply = (handler) => async (req, res) => {
    try {
        res.json({ status: 'ok', ...await handler(req) });
    } catch (error) {
        logger.error(`[WebUI] ${req.method} ${req.path} failed: ${error.message}`);
        res.status(error.anthropic?.statusCode || 500).json({ status: 'error', error: error.message });
    }
};

/** @param {import('express').Express} app */
export function mountBackendRoutes(app) {
    app.get('/api/backend', reply(() => ({ backend: getBackend(), backends: BACKENDS })));

    app.post('/api/backend', async (req, res) => {
        const { backend } = req.body;
        if (!BACKENDS.includes(backend)) {
            return res.status(400).json({ status: 'error', error: `backend must be one of: ${BACKENDS.join(', ')}` });
        }
        if (!setBackend(backend)) {
            return res.status(500).json({ status: 'error', error: 'Failed to save configuration file' });
        }
        res.json({ status: 'ok', backend: getBackend() });
    });

    // Starts agy to check the sign-in, so it is separate from /api/backend.
    app.get('/api/agy/status', reply(async (req) => ({ agy: await getStatus({ refresh: req.query.refresh === 'true' }) })));

    app.get('/api/agy/models', reply(async () => {
        try {
            return await getModelChoice();
        } catch (error) {
            // Signed out, there is nothing to list; the account card says so.
            if (error.code === 'AGY_NOT_SIGNED_IN') return { models: [], values: [], defaultModel: null, missingModel: null };
            throw error;
        }
    }));

    app.get('/api/agy/quota', reply(async () => {
        try {
            return await getQuota();
        } catch (error) {
            if (error.code === 'AGY_NOT_SIGNED_IN') return { signedOut: true, groups: [] };
            throw error;
        }
    }));

    app.post('/api/agy/settings', reply((req) => {
        const updates = validateAgySettings(req.body);
        if (!saveConfig({ agy: updates })) throw new Error('Failed to save configuration file');
        return { agy: { model: config.agy.model, effort: config.agy.effort } };
    }));

    app.post('/api/agy/login', reply(() => startLogin()));

    app.post('/api/agy/login/complete', reply(async (req) => {
        await finishLogin(req.body.code);
        // Running processes still use the earlier sign-in.
        retire();
        return {};
    }));

    app.post('/api/agy/login/cancel', reply(() => {
        cancelLogin();
        return {};
    }));

    app.post('/api/agy/logout', reply(async () => {
        retire();
        await logout();
        return {};
    }));
}
