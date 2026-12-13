// SPDX-License-Identifier: GPL-2.0-or-later
//
// Decisions about what to capture and what to conceal. Pure JavaScript.

// MIME types password managers add to mark a copy as secret. KeePassXC,
// KDE apps and others set `x-kde-passwordManagerHint` (value "secret").
const SECRET_MIME_HINTS = [
    'x-kde-passwordmanagerhint',
];

export function hasSecretHint(mimetypes) {
    return mimetypes.some(m => {
        const lower = m.toLowerCase();
        return SECRET_MIME_HINTS.some(h => lower.includes(h));
    });
}

// Well-known secret formats, matched against the trimmed text. Each can be
// turned off in the settings by its id; `example` is shown there.
export const SECRET_FORMATS = [
    {id: 'private-key', name: 'Private keys', example: 'PEM, OpenSSH and PGP',
        re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/},
    {id: 'jwt', name: 'JSON Web Tokens', example: 'eyJhbGciOi…',
        re: /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+$/},
    {id: 'github', name: 'GitHub tokens', example: 'ghp_…, gho_…, github_pat_…',
        re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/},
    {id: 'gitlab', name: 'GitLab tokens', example: 'glpat-…',
        re: /\bglpat-[A-Za-z0-9_-]{20,}\b/},
    {id: 'openai-anthropic', name: 'OpenAI and Anthropic API keys', example: 'sk-…, sk-proj-…, sk-ant-…',
        re: /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/},
    {id: 'stripe', name: 'Stripe secret keys', example: 'sk_live_…, rk_test_…',
        re: /\b[sr]k_(live|test)_[A-Za-z0-9]{16,}\b/},
    {id: 'slack', name: 'Slack tokens', example: 'xoxb-…, xoxp-…',
        re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/},
    {id: 'aws', name: 'AWS access key IDs', example: 'AKIA…',
        re: /\bAKIA[0-9A-Z]{16}\b/},
    {id: 'google', name: 'Google API keys', example: 'AIza…',
        re: /\bAIza[0-9A-Za-z_-]{35}\b/},
    {id: 'npm', name: 'npm tokens', example: 'npm_…',
        re: /\bnpm_[A-Za-z0-9]{36}\b/},
    {id: 'huggingface', name: 'Hugging Face tokens', example: 'hf_…',
        re: /\bhf_[A-Za-z0-9]{30,}\b/},
];

// Id of the generated-password heuristic (looksRandom), for the same setting.
export const RANDOM_ID = 'random';

function shannonEntropy(s) {
    const counts = new Map();
    for (const ch of s)
        counts.set(ch, (counts.get(ch) ?? 0) + 1);
    let h = 0;
    for (const n of counts.values()) {
        const p = n / s.length;
        h -= p * Math.log2(p);
    }
    return h;
}

// Only characters that occur in ordinary paths and addresses, so a password
// that merely starts with `/` or contains an `@` is still checked.
const PATH = /^(~|\.{1,2}|\.[\w-]+)?\/[\w.+@~/-]*$/;
const EMAIL = /^[\w.+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;

// True if a single "word" looks like a generated password or random token.
// URLs, paths and e-mail addresses are excluded. Two rules:
//   16–256 characters: at least three of lower case, upper case, digits and
//     symbols, and high entropy.
//   12–15 characters: upper case, lower case and digits, with digits in more
//     than one place and not only at the end (ADS798jh1jad, not getUserName2),
//     and some entropy. Short strings need the stricter shape, as identifiers
//     and product codes are that long too.
function looksRandom(t) {
    if (t.length < 12 || t.length > 256 || /\s/.test(t))
        return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || EMAIL.test(t))
        return false;
    // Base64 uses only path characters, so a path also needs segments that
    // do not look like random base64 themselves.
    if (PATH.test(t) && !t.split('/').some(s => /^[A-Za-z0-9+]+$/.test(s) && looksRandom(s)))
        return false;
    const lower = /[a-z]/.test(t), upper = /[A-Z]/.test(t), digit = /[0-9]/.test(t);
    if (t.length < 16) {
        const digitRuns = t.match(/[0-9]+/g) ?? [];
        return lower && upper && digit && digitRuns.length >= 2 &&
            /[0-9][^0-9]/.test(t) && shannonEntropy(t) >= 3.0;
    }
    const classes = (lower ? 1 : 0) + (upper ? 1 : 0) + (digit ? 1 : 0) +
        (/[^A-Za-z0-9]/.test(t) ? 1 : 0);
    return classes >= 3 && shannonEntropy(t) >= 3.5;
}

// `disabled` lists ids of SECRET_FORMATS (or RANDOM_ID) not to check.
export function looksSensitive(text, disabled = []) {
    const t = text.trim();
    if (SECRET_FORMATS.some(f => !disabled.includes(f.id) && f.re.test(t)))
        return true;
    return !disabled.includes(RANDOM_ID) && looksRandom(t);
}

// User regexes; invalid ones are ignored. Returns true if any matches.
export function matchesAnyPattern(text, patterns) {
    for (const p of patterns) {
        if (!p.trim())
            continue;
        let re;
        try {
            re = new RegExp(p);
        } catch {
            continue;
        }
        if (re.test(text))
            return true;
    }
    return false;
}

// `app` is {id, wmClass, name} of the focused window (any field may be empty).
// An exclusion matches case-insensitively against the app id (with or without
// `.desktop`), the WM class or the app name.
export function isAppExcluded(app, exclusions) {
    if (!app)
        return false;
    const fields = [app.id, app.id?.replace(/\.desktop$/, ''), app.wmClass, app.name]
        .filter(Boolean)
        .map(f => f.toLowerCase());
    return exclusions
        .map(x => x.trim().toLowerCase())
        .filter(Boolean)
        .some(x => fields.some(f => f === x || f.endsWith(`.${x}`) || f.endsWith(`_${x}`)));
}
