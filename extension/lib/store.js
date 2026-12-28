// Keeps the current Docker state and tells the panel when it changes.
//
// Signals: 'state', 'count', 'containers', 'images', 'volumes', 'usage'
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {DEFAULT_SOCKET, Engine} from './engine.js';
import * as Model from './model.js';

Gio._promisify(Gio.DBusConnection.prototype, 'call', 'call_finish');

const HISTORY_US = 60 * 1e6;
const SAMPLE_SECONDS = 2;
const EVENT_DELAY_MS = 200;
const RETRY_SECONDS = [2, 5, 10, 30, 60];
const EVENTS = ['create', 'start', 'die', 'pause', 'unpause', 'destroy', 'rename', 'update', 'oom',
    'pull', 'load', 'import', 'tag', 'untag', 'delete', 'prune', 'mount', 'unmount'];

/** Runs fn at most once at a time; calls made meanwhile lead to one more run. */
function coalesce(fn) {
    let running = null, again = false;
    return () => {
        if (running) {
            again = true;
            return running;
        }
        running = (async () => {
            try {
                do {
                    again = false;
                    // eslint-disable-next-line no-await-in-loop
                    await fn();
                } while (again);
            } finally {
                running = null;
            }
        })();
        return running;
    };
}

export class Store extends EventEmitter {
    constructor(socketPath) {
        super();
        this.socketPath = socketPath;
        this.engine = new Engine(socketPath);

        this.state = 'connecting'; // connecting | ok | stopped | denied | missing | error
        this.message = '';
        this.running = null;
        this.containers = [];
        this.images = null;
        this.imagesSize = null;
        this.volumes = null;
        this.volumeSizes = null;
        this.usage = new Map();

        this._destroyed = false;
        this._watching = false;
        this._attempt = 0;
        this._timers = new Map();
        this._dirty = new Set();
        this._cancellable = new Gio.Cancellable();

        this.refreshContainers = coalesce(() => this._loadContainers());
        this._refreshCount = coalesce(() => this._loadCount());
        this._refreshImages = coalesce(() => this._loadImages());
        this._refreshVolumes = coalesce(() => this._loadVolumes());
        this._sample = coalesce(() => this._loadUsage());

        // dockerd writes its PID file next to the socket when it starts.
        const folder = GLib.path_get_dirname(socketPath);
        this._monitors = [socketPath, `${folder}/docker.pid`].map(path => {
            try {
                const monitor = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, null);
                monitor.connect('changed', (_m, _f, _o, type) => {
                    if (this.state !== 'ok' && this.state !== 'connecting' && type === Gio.FileMonitorEvent.CREATED) {
                        this._attempt = 0;
                        this._after('connect', 1000, () => this.connectDocker());
                    }
                });
                return monitor;
            } catch {
                return null; // The folder does not exist.
            }
        }).filter(Boolean);

        this.connectDocker();
    }

    destroy() {
        this._destroyed = true;
        for (const id of this._timers.values())
            GLib.source_remove(id);
        this._timers.clear();
        for (const monitor of this._monitors)
            monitor.cancel();
        this._cancellable.cancel();
        this.engine.destroy();
        this.disconnectAll();
    }

    /** Named one-shot timer; setting it again restarts it. */
    _after(name, ms, fn) {
        this._cancelTimer(name);
        this._timers.set(name, GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers.delete(name);
            fn();
            return GLib.SOURCE_REMOVE;
        }));
    }

    _cancelTimer(name) {
        if (this._timers.has(name))
            GLib.source_remove(this._timers.get(name));
        this._timers.delete(name);
    }

    _setState(state, message = '') {
        this.state = state;
        this.message = message;
        if (state !== 'ok' && state !== 'connecting') {
            this.running = null;
            this.usage.clear();
            this.emit('count');
        }
        this.emit('state');
    }

    /**
     * With socket activation, just connecting starts Docker again. Ask systemd
     * first so the panel never revives a service the user has stopped.
     */
    async _serviceStopped() {
        if (this.socketPath !== DEFAULT_SOCKET && this.socketPath !== '/run/docker.sock')
            return false;
        try {
            const reply = await Gio.DBus.system.call('org.freedesktop.systemd1',
                '/org/freedesktop/systemd1/unit/docker_2eservice',
                'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', ['org.freedesktop.systemd1.Unit']),
                new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 5000, this._cancellable);
            const [unit] = reply.deepUnpack();
            return unit.LoadState.deepUnpack() === 'loaded' &&
                ['inactive', 'deactivating', 'failed'].includes(unit.ActiveState.deepUnpack());
        } catch {
            return false; // No systemd; connecting is the only way to find out.
        }
    }

    /** `force` connects even when that would start Docker. */
    async connectDocker(force = false) {
        this._cancelTimer('connect');
        if (this._connecting || this.state === 'ok')
            return;
        this._connecting = true;
        try {
            if (!force && await this._serviceStopped()) {
                if (!this._destroyed)
                    this._setState('stopped');
                return;
            }
            await this.engine.negotiate();
            await this._loadCount();
            if (this._destroyed)
                return;
            this._attempt = 0;
            this._wasConnected = true;
            this._setState('ok');
            this._followEvents();
            if (this._watching)
                this._refreshAll();
        } catch (e) {
            this._failed(e);
        } finally {
            this._connecting = false;
        }
    }

    _failed(e) {
        if (this._destroyed || e.kind === 'cancelled')
            return;
        let state = {denied: 'denied', missing: 'missing', refused: 'stopped'}[e.kind] ?? 'error';
        if (state === 'missing' && this._wasConnected)
            state = 'stopped'; // Docker can take its socket along when it stops.
        this._setState(state, e.message);
        if (state !== 'denied' && state !== 'missing') {
            const wait = RETRY_SECONDS[Math.min(this._attempt++, RETRY_SECONDS.length - 1)];
            this._after('connect', wait * 1000, () => this.connectDocker());
        }
    }

    async _followEvents() {
        try {
            await this.engine.stream('/events',
                {filters: {type: ['container', 'image', 'volume'], event: EVENTS}},
                event => this._onEvent(event));
        } catch (e) {
            if (this._destroyed || e.kind === 'cancelled')
                return;
            console.warn(`Docker Panel: lost the event stream: ${e.message}`);
        }
        if (this._destroyed)
            return;
        // Give systemd a moment to notice that Docker is stopping.
        this._setState('stopped');
        this._after('connect', 1500, () => this.connectDocker());
    }

    _onEvent(event) {
        // A container that starts or stops can change what is in use.
        this._dirty.add(event.Type);
        // Not restarted by later events, or a busy daemon would never refresh.
        if (!this._timers.has('events')) {
            this._after('events', EVENT_DELAY_MS, () => {
                const dirty = new Set(this._dirty);
                this._dirty.clear();
                this._quietly(this._watching
                    ? this._refreshDirty(dirty)
                    : this._refreshCount());
            });
        }
    }

    async _refreshDirty(dirty) {
        await Promise.all([
            this.refreshContainers(),
            dirty.has('image') ? this._refreshImages() : null,
            dirty.has('volume') ? this._refreshVolumes() : null,
        ]);
    }

    _refreshAll() {
        this._quietly(this._refreshDirty(new Set(['image', 'volume'])));
        this._startSampling();
    }

    /** A failed background refresh keeps the old data; the event stream reports a lost daemon. */
    _quietly(promise) {
        promise.catch(e => {
            if (!this._destroyed && e.kind !== 'cancelled')
                console.warn(`Docker Panel: ${e.message}`);
        });
    }

    /** Called when the panel opens. */
    watch() {
        this._watching = true;
        if (this.state === 'ok') {
            this._refreshAll();
        } else {
            this._attempt = 0;
            this.connectDocker();
        }
    }

    /** Called when the panel closes. */
    unwatch() {
        this._watching = false;
        this._cancelTimer('sample');
    }

    async _loadCount() {
        const list = await this.engine.request('GET', '/containers/json', {query: {filters: {status: ['running']}}});
        this._setCount(list.length);
    }

    _setCount(count) {
        if (count !== this.running && !this._destroyed) {
            this.running = count;
            this.emit('count');
        }
    }

    async _loadContainers() {
        const list = await this.engine.request('GET', '/containers/json', {query: {all: 1}});
        if (this._destroyed)
            return;
        this.containers = list.map(Model.container);
        this._setCount(this.containers.filter(c => c.state === 'running').length);
        const live = new Set(this.containers.filter(c => c.live).map(c => c.id));
        for (const id of this.usage.keys()) {
            if (!live.has(id))
                this.usage.delete(id);
        }
        this.emit('containers');
    }

    async _loadImages() {
        const [list, df] = await Promise.all([
            this.engine.request('GET', '/images/json', {timeout: 60}),
            // Images share layers, so adding up their sizes would be too much.
            this.engine.request('GET', '/system/df', {query: {type: 'image'}, timeout: 60}).catch(() => null),
        ]);
        if (this._destroyed)
            return;
        this.images = list;
        this.imagesSize = df?.LayersSize ?? null;
        this.emit('images');
    }

    async _loadVolumes() {
        const {Volumes: list} = await this.engine.request('GET', '/volumes');
        if (this._destroyed)
            return;
        this.volumes = list ?? [];
        this.emit('volumes');
        if (this.volumeSizes)
            await this.loadVolumeSizes();
    }

    /** Slow: Docker walks through every volume. Only for an open Volumes section. */
    async loadVolumeSizes() {
        const {Volumes: list} = await this.engine.request('GET', '/system/df',
            {query: {type: 'volume'}, timeout: 0});
        if (this._destroyed)
            return;
        this.volumeSizes = new Map((list ?? []).map(v => [v.Name, v.UsageData?.Size ?? -1]));
        this.emit('volumes');
    }

    forgetVolumeSizes() {
        this.volumeSizes = null;
    }

    _startSampling() {
        this._cancelTimer('sample');
        const tick = async first => {
            await this._sample().catch(() => {});
            if (!this._watching || this._destroyed || this.state !== 'ok')
                return;
            // CPU usage needs two samples, so take the second one sooner.
            this._after('sample', first ? 1000 : SAMPLE_SECONDS * 1000, () => tick(false));
        };
        tick(true);
    }

    async _loadUsage() {
        if (!this.containers.length)
            await this.refreshContainers();
        await Promise.all(this.containers.filter(c => c.live).map(c => this._loadContainerUsage(c)));
        if (!this._destroyed)
            this.emit('usage');
    }

    async _loadContainerUsage(c) {
        let raw;
        try {
            raw = await this.engine.request('GET', `/containers/${c.id}/stats`,
                {query: {'stream': 'false', 'one-shot': 'true'}});
        } catch {
            return; // It stopped in the meantime.
        }
        const now = GLib.get_monotonic_time();
        const entry = this.usage.get(c.id) ?? {history: []};
        // After a pause in sampling the difference would span the whole gap.
        const fresh = entry.raw && now - entry.time < 10 * 1e6;
        const sample = Model.usage(raw, fresh ? entry.raw : null);
        entry.raw = raw;
        entry.time = now;
        entry.now = sample;
        entry.history = entry.history.filter(h => now - h.time < HISTORY_US + 4e6);
        if (sample.cpu !== null)
            entry.history.push({time: now, cpu: sample.cpu, memory: sample.memory});
        this.usage.set(c.id, entry);
    }
}
