/**
 * The Claude Code settings preset for the agy backend.
 */

import { DEFAULT_PORT } from '../constants.js';
import { logger } from '../utils/logger.js';
import { getModelChoice } from './account.js';
import { configuredModel } from './models.js';

export const AGY_PRESET_NAME = 'Antigravity CLI (agy)';

// The account's models now; the configured one while they cannot be listed.
async function currentModels() {
    try {
        const { models, defaultModel } = await getModelChoice();
        if (defaultModel) return { model: defaultModel, ids: models.map(entry => entry.id) };
    } catch (error) {
        logger.debug(`[Agy] Building the preset without the model list: ${error.message}`);
    }
    return { model: configuredModel(), ids: null };
}

/**
 * Every Claude Code role on the default agy model. Without a level in the name,
 * thinking follows Claude Code's effort; background roles stay low where the
 * model has that level. "[1m]" tells Claude Code that the model takes a million
 * tokens.
 */
export async function agyClaudePreset() {
    const { model, ids } = await currentModels();
    const named = (id) => (id.startsWith('gemini-') ? `${id}[1m]` : id);
    const hasLow = model.startsWith('gemini-') && (!ids || ids.includes(`${model}-low`));
    return {
        name: AGY_PRESET_NAME,
        config: {
            ANTHROPIC_AUTH_TOKEN: 'test',
            ANTHROPIC_BASE_URL: `http://localhost:${process.env.PORT || DEFAULT_PORT}`,
            ANTHROPIC_MODEL: named(model),
            ANTHROPIC_DEFAULT_OPUS_MODEL: named(model),
            ANTHROPIC_DEFAULT_SONNET_MODEL: named(model),
            ANTHROPIC_DEFAULT_HAIKU_MODEL: named(hasLow ? `${model}-low` : model),
            CLAUDE_CODE_SUBAGENT_MODEL: named(model),
            ENABLE_EXPERIMENTAL_MCP_CLI: 'true'
        }
    };
}
