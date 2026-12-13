// SPDX-License-Identifier: GPL-2.0-or-later
//
// Durations for the settings window: the values a time setting steps through
// and how they are shown and typed. Pure JavaScript. All values in seconds.

const MIN = 60, HOUR = 3600, DAY = 86400;

// Steps above a minute: [from, step]. Coarser as values grow, since nobody
// needs 37 vs 38 minutes.
const COARSE = [
    [MIN, MIN],              // 1–10 min by 1 min
    [10 * MIN, 5 * MIN],     // 10–60 min by 5 min
    [HOUR, 15 * MIN],        // 1–3 h by 15 min
    [3 * HOUR, HOUR],        // 3–24 h by 1 h
    [DAY, 12 * HOUR],        // then by 12 h
];

// Values from 0 up to `max`: `minStep` seconds apart below a minute (none if
// it is a minute or more), then the COARSE steps. `max` is always included.
export function ladder(max, minStep = 5) {
    const steps = [0];
    const add = (from, to, step) => {
        for (let v = from; v < to && v <= max; v += step)
            steps.push(v);
    };
    if (minStep < MIN)
        add(minStep, MIN, minStep);
    COARSE.forEach(([from, step], i) => add(from, COARSE[i + 1]?.[0] ?? Infinity, step));
    if (steps[steps.length - 1] !== max)
        steps.push(max);
    return steps;
}

// Index of the value in `steps` closest to `seconds`.
export function nearest(steps, seconds) {
    let best = 0;
    for (let i = 1; i < steps.length; i++) {
        if (Math.abs(steps[i] - seconds) < Math.abs(steps[best] - seconds))
            best = i;
    }
    return best;
}

// 45 s, 5 min, 1 h 15 min, 2 d 3 h. 0 shows `zeroLabel`.
export function format(seconds, zeroLabel = '0 s') {
    if (seconds <= 0)
        return zeroLabel;
    if (seconds < MIN)
        return `${seconds} s`;
    if (seconds < HOUR)
        return `${Math.round(seconds / MIN)} min`;
    const pair = (big, bigUnit, small, smallUnit) => small ? `${big} ${bigUnit} ${small} ${smallUnit}` : `${big} ${bigUnit}`;
    if (seconds < DAY) {
        const m = Math.round(seconds / MIN);
        return pair(Math.floor(m / 60), 'h', m % 60, 'min');
    }
    const h = Math.round(seconds / HOUR);
    return pair(Math.floor(h / 24), 'd', h % 24, 'h');
}

// The unit a value is shown in, and so the unit of a bare typed number.
function shownUnit(seconds) {
    if (seconds < MIN)
        return 1;
    if (seconds < HOUR)
        return MIN;
    return seconds < DAY ? HOUR : DAY;
}

const UNITS = [
    [/^(s|sec|secs|second|seconds)$/, 1],
    [/^(m|min|mins|minute|minutes)$/, MIN],
    [/^(h|hr|hrs|hour|hours)$/, HOUR],
    [/^(d|day|days)$/, DAY],
];

// Parses typed text such as `90 s`, `5 min`, `1h30`, `2 d` or `never`. A
// number without a unit is taken in the unit of `current` (the value shown
// before editing); a number after another one without a unit (`1h30`) in the
// next smaller unit. Returns seconds, or null if the text makes no sense.
export function parse(text, current = 0, zeroLabel = '') {
    const t = text.trim().toLowerCase();
    if (t === '' || ['never', 'off', zeroLabel.toLowerCase()].includes(t))
        return 0;
    const parts = [...t.matchAll(/(\d+(?:[.,]\d+)?)\s*([a-z]*)/g)];
    if (parts.length === 0 || parts.map(p => p[0]).join('').replace(/\s/g, '') !== t.replace(/\s/g, ''))
        return null;
    let total = 0, lastUnit = 0;
    for (const [, num, word] of parts) {
        let unit;
        if (word) {
            unit = UNITS.find(([re]) => re.test(word))?.[1];
            if (!unit)
                return null;
        } else if (lastUnit) {
            unit = {[DAY]: HOUR, [HOUR]: MIN, [MIN]: 1}[lastUnit] ?? 1;
        } else {
            unit = shownUnit(current);
        }
        total += parseFloat(num.replace(',', '.')) * unit;
        lastUnit = unit;
    }
    return Math.round(total);
}
