// Text formatting. No GNOME Shell imports, so tests and prefs can use it too.
import GLib from 'gi://GLib';

export function bytes(n) {
    if (n === null || n === undefined || n < 0)
        return '–';
    if (n < 1e3)
        return `${Math.round(n)} B`;
    if (n < 1e6)
        return `${Math.round(n / 1e3)} kB`;
    if (n < 999.5e6)
        return n < 9.95e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')} MB` : `${Math.round(n / 1e6)} MB`;
    return `${(n / 1e9).toFixed(1)} GB`;
}

export function percent(n) {
    if (n === null || n === undefined)
        return '–';
    return n >= 1000 ? `${Math.round(n)}%` : `${n.toFixed(1)}%`;
}

function local(value) {
    const dt = typeof value === 'number'
        ? GLib.DateTime.new_from_unix_utc(value)
        : GLib.DateTime.new_from_iso8601(value ?? '', GLib.TimeZone.new_utc());
    // Docker uses year 1 for "never".
    return dt && dt.get_year() > 1 ? dt.to_local() : null;
}

export const day = value => local(value)?.format('%-d %b %Y') ?? 'Unknown';
export const dayTime = value => local(value)?.format('%-d %b, %H:%M') ?? null;

/** How long ago, worded like `docker ps`. */
export function duration(seconds) {
    const minutes = Math.floor(seconds / 60);
    const hours = Math.round(seconds / 3600);
    if (seconds < 1)
        return 'less than a second';
    if (seconds < 60)
        return seconds < 2 ? '1 second' : `${Math.floor(seconds)} seconds`;
    if (minutes < 60)
        return minutes === 1 ? 'about a minute' : `${minutes} minutes`;
    if (hours < 48)
        return hours === 1 ? 'about an hour' : `${hours} hours`;
    const days = Math.floor(hours / 24);
    if (days < 14)
        return `${days} days`;
    if (days < 60)
        return `${Math.floor(days / 7)} weeks`;
    return days < 730 ? `${Math.floor(days / 30)} months` : `${Math.floor(days / 365)} years`;
}

/** Docker's "Up 3 minutes (healthy)", with the time counted from `startedAt` to `now` (Unix seconds). */
export function upStatus(status, startedAt, now) {
    const start = local(startedAt)?.to_unix();
    return start ? status.replace(/^Up [^(]*[^( ]/, () => `Up ${duration(Math.max(0, now - start))}`) : status;
}

export const shortId = id => id.replace(/^sha256:/, '').slice(0, 12);

export function shellQuote(word) {
    return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

export const joinCommand = argv => argv.map(shellQuote).join(' ');

/** "a", "a and b", "a, b and 9 more" */
export function nameList(names) {
    if (names.length <= 2)
        return names.join(' and ');
    return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}
