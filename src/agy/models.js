/**
 * agy's model names, and which model stands in when the chosen one is gone.
 */

import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { AGY_BASE_MODEL } from './constants.js';

const LEVEL = /-(low|medium|high|xhigh)$/;

/**
 * The model of an id such as "gemini-4-hydrogen-high". Only Gemini ids carry the
 * thinking level; in other ids a "-medium" ending is part of the name.
 */
export const withoutLevel = (id) => (id.startsWith('gemini-') ? id.replace(LEVEL, '') : id);

/** The models behind the ids `agy models` lists, as a session names them. */
export const modelValues = (ids) => [...new Set(ids.map(withoutLevel))];

export const configuredModel = () => config.agy?.model || AGY_BASE_MODEL;

const reportedMissing = new Set();

/**
 * The model that answers when a request names none of the account's: the
 * configured one while the account offers it.
 * @param {string[]} offered - Model values of the agy account
 * @returns {string|null} null when the account reports no models
 */
export function pickDefaultModel(offered) {
    if (!offered.length) return null;
    const configured = configuredModel();
    if (offered.includes(configured)) return configured;

    const stand = [AGY_BASE_MODEL, offered.find(id => id.startsWith('gemini-'))]
        .find(id => offered.includes(id)) || offered[0];
    if (!reportedMissing.has(configured)) {
        reportedMissing.add(configured);
        logger.warn(`[Agy] The agy account no longer offers ${configured}; ${stand} answers instead. Change agy.model.`);
    }
    return stand;
}
