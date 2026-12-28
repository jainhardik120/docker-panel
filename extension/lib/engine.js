// Minimal asynchronous Docker Engine API client over the Unix socket.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');
Gio._promisify(Soup.Session.prototype, 'send_async', 'send_finish');

// Not _promisify: GNOME Shell already did that for this method, with a finish
// function that returns bytes.
const readLine = (input, cancellable) => new Promise((resolve, reject) => {
    input.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (stream, result) => {
        try {
            resolve(stream.read_line_finish_utf8(result)[0]);
        } catch (e) {
            reject(e);
        }
    });
});

export const DEFAULT_SOCKET = '/var/run/docker.sock';
const NEWEST_API = [1, 44];
const DEFAULT_TIMEOUT = 20;

/** kind: 'denied' | 'missing' | 'refused' | 'timeout' | 'cancelled' | 'http' | 'other' */
export class DockerError extends Error {
    constructor(kind, message, status = 0) {
        super(message);
        this.name = 'DockerError';
        this.kind = kind;
        this.status = status;
    }
}

function translate(e, timedOut) {
    if (e instanceof DockerError)
        return e;
    if (timedOut)
        return new DockerError('timeout', 'Docker did not answer in time');
    const is = code => e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, code);
    if (is(Gio.IOErrorEnum.CANCELLED))
        return new DockerError('cancelled', 'Cancelled');
    if (is(Gio.IOErrorEnum.PERMISSION_DENIED))
        return new DockerError('denied', e.message);
    if (is(Gio.IOErrorEnum.NOT_FOUND))
        return new DockerError('missing', e.message);
    if (is(Gio.IOErrorEnum.CONNECTION_REFUSED))
        return new DockerError('refused', e.message);
    return new DockerError('other', e.message);
}

export class Engine {
    constructor(socketPath) {
        this._session = new Soup.Session({
            remote_connectable: Gio.UnixSocketAddress.new(socketPath),
            // Long requests (events, stopping many containers) must not starve the rest.
            max_conns: 200,
            max_conns_per_host: 200,
            timeout: 0,
        });
        this._pending = new Set();
        this._timers = new Set();
        this._api = '';
    }

    destroy() {
        for (const cancellable of this._pending)
            cancellable.cancel();
        this._pending.clear();
        for (const id of this._timers)
            GLib.source_remove(id);
        this._timers.clear();
        this._session?.abort();
        this._session = null;
    }

    /** Pick an API version both sides know. Must run before other requests. */
    async negotiate() {
        this._api = '';
        const version = await this.request('GET', '/version', {timeout: 30});
        const [major, minor] = version.ApiVersion.split('.').map(Number);
        const old = major < NEWEST_API[0] || (major === NEWEST_API[0] && minor < NEWEST_API[1]);
        this._api = `/v${(old ? [major, minor] : NEWEST_API).join('.')}`;
        return version;
    }

    _message(method, path, query) {
        const pairs = Object.entries(query ?? {}).map(([k, v]) =>
            `${k}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : v)}`);
        const url = `http://docker${this._api}${path}${pairs.length ? `?${pairs.join('&')}` : ''}`;
        return Soup.Message.new(method, url);
    }

    /** timeout in seconds; 0 waits for as long as Docker needs. */
    async request(method, path, {query, timeout = DEFAULT_TIMEOUT} = {}) {
        if (!this._session)
            throw new DockerError('cancelled', 'Cancelled');

        const message = this._message(method, path, query);
        const cancellable = new Gio.Cancellable();
        let timer = 0, timedOut = false;
        this._pending.add(cancellable);
        if (timeout) {
            timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
                this._timers.delete(timer);
                timer = 0;
                timedOut = true;
                cancellable.cancel();
                return GLib.SOURCE_REMOVE;
            });
            this._timers.add(timer);
        }

        try {
            const reply = await this._session.send_and_read_async(
                message, GLib.PRIORITY_DEFAULT, cancellable);
            const status = message.get_status();
            const body = method === 'HEAD' ? '' : new TextDecoder().decode(reply.get_data() ?? new Uint8Array());
            // 304: the container already was in the requested state.
            if (status >= 400)
                throw new DockerError('http', errorText(body) || `Docker error ${status}`, status);
            return body && status !== 304 ? JSON.parse(body) : null;
        } catch (e) {
            throw translate(e, timedOut);
        } finally {
            if (timer && this._timers.delete(timer))
                GLib.source_remove(timer);
            this._pending.delete(cancellable);
        }
    }

    /** Calls onItem for every JSON line. Resolves when Docker closes the stream. */
    async stream(path, query, onItem) {
        const message = this._message('GET', path, query);
        const cancellable = new Gio.Cancellable();
        this._pending.add(cancellable);
        let input = null;
        try {
            const raw = await this._session.send_async(message, GLib.PRIORITY_DEFAULT, cancellable);
            input = new Gio.DataInputStream({base_stream: raw});
            if (message.get_status() >= 400)
                throw new DockerError('http', `Docker error ${message.get_status()}`, message.get_status());
            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                const line = await readLine(input, cancellable);
                if (line === null)
                    return;
                if (line.trim())
                    onItem(JSON.parse(line));
            }
        } catch (e) {
            throw translate(e, false);
        } finally {
            this._pending.delete(cancellable);
            input?.close_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
                try {
                    stream.close_finish(res);
                } catch {
                    // The connection is already gone.
                }
            });
        }
    }

    /** Whether a path exists in a container's filesystem. Runs nothing inside it. */
    async pathExists(id, path) {
        try {
            await this.request('HEAD', `/containers/${id}/archive`, {query: {path}});
            return true;
        } catch (e) {
            if (e.status === 404)
                return false;
            throw e;
        }
    }
}

function errorText(body) {
    try {
        return JSON.parse(body).message ?? '';
    } catch {
        return body.trim();
    }
}
