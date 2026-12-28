/**
 * Neutralizes the calling product's name in system prompts, for both backends.
 */

// cloudcode-pa returns an opaque 429 RESOURCE_EXHAUSTED (reported as "quota
// exhausted", even when quota remains) when a request's system prompt names a
// known third-party AI product — e.g. an agent whose identity line says it was
// "created by <vendor>". This is the same class of problem as the "Antigravity"
// identity handling in request-builder.js (issue #76), but for the *caller's*
// identity. We neutralize those strings in the caller-supplied system parts.
//
// Defaults cover agents commonly used with this proxy; extend or override with
// the ANTIGRAVITY_SCRUB_IDENTITY env var, formatted as a comma-separated list of
// "Term=>Replacement" pairs, e.g. "Nous Research=>the team,Hermes=>the assistant".
//
// Claude Code and Anthropic are listed explicitly: issue #375 identified
// "You are Claude Code, Anthropic's official CLI for Claude." as a 429 trigger
// alongside the billing header, but the merged fix (2f6afae) only stripped the
// header and left both names in place.
//
// Matching is case-sensitive on purpose, so lower-case header names
// (x-anthropic-beta, anthropic-version) and file names (CLAUDE.md) are left
// alone. The bare word "Claude" is deliberately NOT scrubbed: it is legitimate
// in model self-descriptions, and requests succeed with it present once the two
// names above are neutralized.
const DEFAULT_IDENTITY_SCRUB = [
    ['Nous Research', 'the assistant team'],
    ['Hermes Agent', 'the assistant'],
    ['Hermes', 'the assistant'],
    ['Claude Code', 'the assistant'],
    ['Anthropic', 'the vendor']
];

function parseIdentityScrubEnv(raw) {
    if (!raw) return [];
    return raw
        .split(',')
        .map((pair) => {
            const idx = pair.indexOf('=>');
            if (idx === -1) return null;
            return [pair.slice(0, idx).trim(), pair.slice(idx + 2).trim()];
        })
        .filter((rule) => rule && rule[0].length > 0);
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Terms match as whole words only, so identifiers that merely contain a term
// (convertAnthropicToGoogle, AnthropicRequest, HermesHandler) are left alone.
const IDENTITY_SCRUB_RULES = [
    ...DEFAULT_IDENTITY_SCRUB,
    ...parseIdentityScrubEnv(process.env.ANTIGRAVITY_SCRUB_IDENTITY)
].map(([term, replacement]) => [new RegExp(`\\b${escapeRegExp(term)}\\b`, 'g'), replacement]);

export function scrubClientIdentity(text) {
    if (typeof text !== 'string') return text;
    let out = text;
    for (const [pattern, replacement] of IDENTITY_SCRUB_RULES) {
        out = out.replace(pattern, () => replacement);
    }
    return out;
}
