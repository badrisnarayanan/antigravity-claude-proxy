/**
 * agy reports a web search as its query only. The pages come as links in its
 * answer, which is turned into the result list Claude Code expects.
 */

import { resolveGroundingUrl } from '../format/response-converter.js';

const MARKDOWN_LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL = /https?:\/\/[^\s<>()\]"'`]+/g;
const TRAILING = /[.,;:!?]+$/;
const MAX_RESULTS = 20;

function hostOf(url) {
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    } catch {
        return url;
    }
}

const hostMatches = (host, domain) => {
    const bare = String(domain).toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '');
    return Boolean(bare) && (host === bare || host.endsWith(`.${bare}`));
};

/** Whether a page passes the request's allowed and blocked domain lists. */
export function domainAllowed(url, { allowed = [], blocked = [] } = {}) {
    const host = hostOf(url).toLowerCase();
    if (blocked.some(domain => hostMatches(host, domain))) return false;
    return allowed.length === 0 || allowed.some(domain => hostMatches(host, domain));
}

/**
 * The links of an answer with Google's search redirects replaced by the pages
 * they lead to, in the list and in the text.
 * @param {string} text
 * @param {{ allowed?: string[], blocked?: string[] }} [limits]
 * @returns {Promise<{ text: string, results: Object[] }>}
 */
export async function resolvedPages(text, limits) {
    const found = linksFrom(text);
    const resolved = await Promise.all(found.map(result => resolveGroundingUrl(result.url)));
    let answer = text;
    found.forEach((result, index) => {
        if (resolved[index] === result.url) return;
        answer = answer.split(result.url).join(resolved[index]);
        result.url = resolved[index];
    });
    // The limits reach agy as a request only; the pages are checked here.
    const results = found.filter(result => domainAllowed(result.url, limits));
    return { text: answer, results };
}

/**
 * @param {string} text - agy's answer
 * @returns {Array<{type: string, title: string, url: string, encrypted_content: string, page_age: null}>}
 */
export function linksFrom(text) {
    const found = new Map();
    const add = (url, title) => {
        const clean = url.replace(TRAILING, '');
        if (!found.has(clean) && found.size < MAX_RESULTS) found.set(clean, title || hostOf(clean));
    };
    for (const [, title, url] of String(text).matchAll(MARKDOWN_LINK)) add(url, title.trim());
    for (const [url] of String(text).matchAll(BARE_URL)) add(url, null);
    return [...found].map(([url, title]) => ({
        type: 'web_search_result', title, url, encrypted_content: '', page_age: null
    }));
}
