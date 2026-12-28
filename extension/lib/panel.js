// The panel: search, sections, footer, and everything the buttons do.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {trySpawn} from 'resource:///org/gnome/shell/misc/util.js';

import {ContainerRow, ProjectRow} from './containerRows.js';
import * as Format from './format.js';
import * as Model from './model.js';
import {runCommand} from './runCommand.js';
import {footerButton, Section, StorageRow} from './storageRows.js';
import * as Terminal from './terminal.js';
import {button, column, icon, label, row, setText} from './widgets.js';

const PROBLEMS = {
    connecting: ['Connecting to Docker…', ''],
    stopped: ['Docker is stopped', 'The panel continues when Docker runs again. To start it: sudo systemctl start docker'],
    denied: ['No access to Docker', 'Your user may not use the Docker socket. Run: sudo usermod -aG docker $USER, then log out and back in.'],
    missing: ['Docker was not found', 'There is no Docker socket on this computer. Install Docker, or start it if it is installed.'],
    error: ['Docker is not responding', ''],
};
const DONE = {start: 'started', stop: 'stopped', restart: 'restarted', pause: 'paused', unpause: 'resumed', remove: 'removed'};
const SHELL_PATHS = {
    bash: ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'],
    sh: ['/bin/sh', '/usr/bin/sh', '/busybox/sh'],
    zsh: ['/bin/zsh', '/usr/bin/zsh', '/usr/local/bin/zsh'],
};

export const Panel = GObject.registerClass(
class DockerPanelPanel extends St.BoxLayout {
    _init({store, settings, close, openPreferences}) {
        super._init({style_class: 'dp-panel', orientation: Clutter.Orientation.VERTICAL});
        this.store = store;
        this._settings = settings;
        this._close = close;

        this.busy = new Set();
        this.openContainer = null;
        this.openProjects = new Set();
        this._openStorage = {image: null, volume: null};
        this._openSections = {containers: true, images: false, volumes: false};
        this._rows = {containers: new Map(), image: new Map(), volume: new Map()};
        this._query = '';
        this._confirmation = null;
        this._messageTimer = 0;
        this._pulls = new Set();
        this._cancellable = new Gio.Cancellable();
        this._gone = false;
        this._visible = false;

        this._buildHeader(openPreferences);
        this._buildBody();
        this._buildFooter();

        store.connectObject(
            'state', () => this._sync(),
            'containers', () => this._sync(),
            'images', () => this._syncStorage(),
            'volumes', () => this._syncStorage(),
            'usage', () => this._syncUsage(),
            this);
        this.connect('destroy', () => this._onDestroy());
    }

    _onDestroy() {
        this._gone = true;
        this.store.disconnectObject(this);
        this._clearMessageTimer();
        this._cancellable.cancel();
        for (const process of this._pulls)
            process.force_exit();
        this._pulls.clear();
    }

    _buildHeader(openPreferences) {
        const header = row('dp-header');
        this._search = new St.Entry({
            style_class: 'dp-search',
            hint_text: 'Search containers, images, volumes',
            can_focus: true,
            x_expand: true,
            primary_icon: icon('search', 16),
            accessible_name: 'Search containers, images and volumes',
        });
        this._search.clutter_text.connect('text-changed', () => {
            this._query = this._search.text.trim().toLowerCase();
            this._sync();
        });
        header.add_child(this._search);
        header.add_child(button('dp-icon-button dp-preferences', () => {
            this._close();
            openPreferences();
        }, {child: icon('preferences', 18), accessible_name: 'Preferences'}));
        this.add_child(header);
    }

    _buildBody() {
        this._containers = new Section('Containers', () => this._toggleSection('containers'), true);
        this._images = new Section('Images', () => this._toggleSection('images'));
        this._volumes = new Section('Volumes', () => this._toggleSection('volumes'));
        this._images.add_style_class_name('dp-divided');
        this._volumes.add_style_class_name('dp-divided');
        this._empty = label('Nothing matches your search', 'dp-dim dp-empty', {visible: false});

        const list = column('dp-body');
        for (const child of [this._containers, this._images, this._volumes, this._empty])
            list.add_child(child);
        this._scroll = new St.ScrollView({
            style_class: 'dp-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            // Drawn over the right margin, so rows keep their width when it appears.
            overlay_scrollbars: true,
            y_expand: true,
            child: list,
        });
        this.add_child(this._scroll);

        this._problem = column('dp-problem', {visible: false});
        this._problemTitle = label('', 'dp-strong');
        this._problemText = label('', 'dp-dim');
        this._problemText.clutter_text.set({line_wrap: true, ellipsize: Pango.EllipsizeMode.NONE});
        this._problem.add_child(this._problemTitle);
        this._problem.add_child(this._problemText);
        this._retry = button('dp-button dp-retry', () => this.store.connectDocker(true),
            {label: 'Try again', x_align: Clutter.ActorAlign.START});
        this._problem.add_child(this._retry);
        this.add_child(this._problem);
    }

    _buildFooter() {
        const footer = row('dp-footer');
        this._status = label('', 'dp-status', {x_expand: true});
        this._status.clutter_text.line_wrap = true;
        this._status.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._prune = footerButton('Prune…', () => this._askPrune());
        this._cancel = footerButton('Cancel', () => this._dismiss());
        this._confirm = footerButton('Remove', () => {
            const {run} = this._confirmation;
            this._dismiss();
            run();
        }, 'dp-destructive');
        for (const child of [this._status, this._prune, this._cancel, this._confirm])
            footer.add_child(child);
        this._footer = footer;
        this.add_child(footer);
        this._syncFooter();
    }

    // Opening and closing

    opened() {
        this._visible = true;
        this._sync();
        this.store.watch();
        if (this._openSections.volumes)
            this._loadVolumeSizes();
        this._search.grab_key_focus();
    }

    closed() {
        this._visible = false;
        this.store.unwatch();
        this._confirmation = null;
        this._syncFooter();
    }

    /** Escape first leaves a question or the search. Returns whether it did. */
    escape() {
        if (this._confirmation)
            this._dismiss();
        else if (this._search.text)
            this._search.text = '';
        else
            return false;
        return true;
    }

    // Showing the current state

    _sync() {
        if (this._gone || !this._visible)
            return;
        const {state, message} = this.store;
        const ok = state === 'ok';
        this._scroll.visible = ok;
        this._problem.visible = !ok;
        this._footer.visible = ok;
        if (!ok) {
            const [title, text] = PROBLEMS[state];
            setText(this._problemTitle, title);
            setText(this._problemText, text || message);
            this._problemText.visible = !!(text || message);
            this._retry.visible = state !== 'connecting';
            return;
        }
        this._syncContainers();
        this._syncStorage();
        this._syncFooter();
    }

    /** Create, update, order and remove rows so that they match `items`. */
    _reconcile(box, rows, items) {
        const wanted = new Set(items.map(item => item.key));
        for (const [key, actor] of rows) {
            if (!wanted.has(key)) {
                rows.delete(key);
                actor.destroy();
            }
        }
        items.forEach(({key, create, update}, index) => {
            let actor = rows.get(key);
            if (!actor) {
                actor = create();
                rows.set(key, actor);
                box.insert_child_at_index(actor, index);
            } else if (box.get_child_at_index(index) !== actor) {
                box.set_child_at_index(actor, index);
            }
            update(actor);
        });
    }

    _containerItem(container, text) {
        return {
            key: container.id,
            create: () => new ContainerRow(this, container),
            update: actor => actor.update(container, text),
        };
    }

    _syncContainers() {
        const {containers, running} = this.store;
        if (this.openContainer && !containers.some(c => c.id === this.openContainer))
            this.openContainer = null;

        const entries = Model.arrange(containers, this._query);
        const open = this._query ? entries.length > 0 : this._openSections.containers;
        this._containers.update(this._query
            ? `${entries.length} found`
            : `${running ?? 0} of ${containers.length} running`, null, open);
        this._containersFound = entries.length;

        // Rows of a closed section are not worth keeping.
        this._reconcile(this._containers.list, this._rows.containers, (open ? entries : []).map(e => e.children ? {
            key: `project:${e.project}`,
            create: () => new ProjectRow(this, e.project),
            update: actor => {
                const show = actor.update(e.children);
                this._reconcile(actor.list, actor.rows, show
                    ? e.children.map(c => this._containerItem(c, Model.childLabel(e.project, c.name))) : []);
            },
        } : this._containerItem(e.container, e.container.name)));
    }

    _syncStorage() {
        if (this._gone || !this._visible || this.store.state !== 'ok')
            return;
        const {store} = this;
        const images = (store.images ?? []).map(raw => Model.image(raw, store.containers));
        const volumes = (store.volumes ?? []).map(raw => ({
            ...Model.volume(raw, store.containers), size: store.volumeSizes?.get(raw.Name)}));
        let total = null;
        if (store.volumeSizes)
            total = volumes.reduce((sum, v) => sum + Math.max(0, v.size ?? 0), 0);

        const found = (this._syncStorageSection('image', this._images, 'images', store.images && images, store.imagesSize) +
            this._syncStorageSection('volume', this._volumes, 'volumes', store.volumes && volumes, total));
        this._empty.visible = !!this._query && !found && !this._containersFound;
    }

    _syncStorageSection(kind, section, name, items, total) {
        const query = this._query;
        const shown = (items ?? []).filter(i => !query || Model.matches([i.name, ...i.tags ?? []].join('\n'), query));
        const open = query ? shown.length > 0 : this._openSections[name];
        let totalText = total === null || query ? '' : Format.bytes(total);
        if (kind === 'volume' && open && this._loadingSizes)
            totalText = 'Measuring…';
        section.update(items ? `${shown.length}` : '', totalText, open);
        const keyOf = i => i.id ?? i.name;
        this._reconcile(section.list, this._rows[kind], (open ? shown : []).map(item => ({
            key: keyOf(item),
            create: () => new StorageRow(this, kind, item),
            update: actor => actor.update(item, this._openStorage[kind] === keyOf(item)),
        })));
        return shown.length;
    }

    _syncUsage() {
        if (this._gone || !this._visible)
            return;
        for (const actor of this._rows.containers.values())
            actor.updateUsage(); // Projects pass it on to their containers.
        this._syncFooter();
    }

    _syncFooter() {
        const asking = this._confirmation;
        this._prune.visible = !asking;
        this._cancel.visible = this._confirm.visible = !!asking;
        if (asking) {
            this._confirm.label = asking.verb;
            setText(this._status, asking.text);
        } else if (this._message) {
            setText(this._status, this._message);
        } else {
            let cpu = 0, memory = 0;
            for (const {now} of this.store.usage.values()) {
                cpu += now.cpu ?? 0;
                memory += now.memory;
            }
            setText(this._status, `Total: ${Format.percent(cpu)} CPU, ${memory ? Format.bytes(memory) : '0 MB'} memory`);
        }
    }

    // Folding

    _toggleSection(name) {
        this._openSections[name] = !this._openSections[name];
        if (name === 'volumes') {
            if (this._openSections.volumes)
                this._loadVolumeSizes();
            else
                this.store.forgetVolumeSizes();
        }
        this._sync();
    }

    async _loadVolumeSizes() {
        if (this._loadingSizes)
            return;
        this._loadingSizes = true;
        try {
            await this.store.loadVolumeSizes();
        } catch (e) {
            this.fail(e);
        } finally {
            this._loadingSizes = false;
            this._syncStorage();
        }
    }

    toggleContainer(id) {
        this.openContainer = this.openContainer === id ? null : id;
        this._syncContainers();
    }

    toggleProject(name) {
        if (!this.openProjects.delete(name))
            this.openProjects.add(name);
        this._syncContainers();
    }

    toggleStorage(kind, item) {
        const key = item.id ?? item.name;
        this._openStorage[kind] = this._openStorage[kind] === key ? null : key;
        this._syncStorage();
    }

    // Messages and questions

    _clearMessageTimer() {
        if (this._messageTimer)
            GLib.source_remove(this._messageTimer);
        this._messageTimer = 0;
    }

    /** seconds = 0 keeps the message until the next one. */
    say(message, seconds = 2.6) {
        if (this._gone)
            return;
        this._clearMessageTimer();
        this._message = message;
        if (seconds) {
            this._messageTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, seconds * 1000, () => {
                this._messageTimer = 0;
                this._message = null;
                this._syncFooter();
                return GLib.SOURCE_REMOVE;
            });
        }
        this._syncFooter();
    }

    fail(e) {
        if (e.kind !== 'cancelled')
            this.say(e.message, 8);
    }

    _ask(text, verb, run) {
        this._confirmation = {text, verb, run};
        this._syncFooter();
        // Cancel gets the focus, so a stray Enter does no harm.
        this._cancel.grab_key_focus();
    }

    _dismiss() {
        this._confirmation = null;
        this._syncFooter();
        this._search.grab_key_focus();
    }

    // Containers

    /** Run an action on containers; `group` names the project in messages. */
    async act(action, containers, group = null) {
        const targets = containers.filter(c => !this.busy.has(c.id));
        if (!targets.length) {
            if (!containers.length)
                this.say(`Nothing to ${action}: every container is already ${action === 'start' ? 'running' : 'stopped'}`);
            return;
        }
        targets.forEach(c => this.busy.add(c.id));
        this._syncContainers();
        // Stopping can take ten seconds or more.
        const what = targets.length === 1 && !group ? targets[0].name : group ?? `${targets.length} containers`;
        const doing = {start: 'Starting', stop: 'Stopping', restart: 'Restarting', pause: 'Pausing', unpause: 'Resuming', remove: 'Removing'}[action];
        this.say(`${doing} ${what}…`, 0);

        const {engine} = this.store;
        const results = await Promise.allSettled(targets.map(c => action === 'remove'
            ? engine.request('DELETE', `/containers/${c.id}`, {query: c.live ? {force: 1} : {}, timeout: 0})
            : engine.request('POST', `/containers/${c.id}/${action}`, {timeout: 0})));
        targets.forEach(c => this.busy.delete(c.id));
        if (this._gone)
            return;

        const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
        if (!errors.length) {
            this.say(`${group && action === 'remove' ? `${targets.length} containers of ${group}` : what} ${DONE[action]}`);
        } else if (targets.length === 1) {
            this.fail(errors[0]);
        } else {
            this.say(`${errors.length} of ${targets.length} failed: ${errors[0].message}`, 8);
        }
        // Events do this too, but a failure sends none.
        await this.store.refreshContainers().catch(() => {});
        this._sync();
    }

    askRemoveContainers(containers, group = null) {
        const live = containers.filter(c => c.live).length;
        let text;
        if (!group) {
            text = live ? `Stop and remove ${containers[0].name}?` : `Remove ${containers[0].name}?`;
        } else {
            text = containers.length === 1 ? `Remove the only container of ${group}?`
                : `Remove all ${containers.length} containers of ${group}?`;
            if (live)
                text += ` ${live} ${live === 1 ? 'is' : 'are'} running.`;
        }
        this._ask(text, 'Remove', () => this.act('remove', containers, group));
    }

    async copyInspect(kind, id) {
        const path = {
            containers: `/containers/${id}/json`,
            images: `/images/${encodeURIComponent(id)}/json`,
            volumes: `/volumes/${encodeURIComponent(id)}`,
        }[kind];
        try {
            const info = await this.store.engine.request('GET', path);
            this.copy(JSON.stringify([info], null, 4), 'Inspect JSON');
        } catch (e) {
            this.fail(e);
        }
    }

    async copyRunCommand(container) {
        const {engine} = this.store;
        try {
            const info = await engine.request('GET', `/containers/${container.id}/json`);
            // The image may have been removed; then its defaults are spelled out.
            const image = await engine.request('GET', `/images/${encodeURIComponent(info.Image)}/json`).catch(() => null);
            this.copy(runCommand(info, image), 'Run command');
        } catch (e) {
            this.fail(e);
        }
    }

    copy(text, what) {
        if (this._gone)
            return;
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        this.say(`${what} copied`);
    }

    openUrl(url) {
        this._close();
        Gio.AppInfo.launch_default_for_uri_async(url, global.create_app_launch_context(0, -1), null, (_o, res) => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(res);
            } catch (e) {
                this.fail(e);
            }
        });
    }

    // Terminals

    async _openTerminal(title, argv, keepOpen) {
        try {
            await Terminal.open({
                choice: this._settings.get_string('terminal'),
                customCommand: this._settings.get_string('custom-command'),
                argv, title, keepOpen,
                spawn: trySpawn,
                context: global.create_app_launch_context(0, -1),
                cancellable: this._cancellable,
            });
            if (!this._gone)
                this._close();
        } catch (e) {
            this.say(e.message, 8);
        }
    }

    openLogs(container) {
        this._openTerminal(`Logs: ${container.name}`, Terminal.logsCommand(this.store.socketPath,
            container.name, this._settings.get_int('log-lines')), true);
    }

    async openShell(container) {
        if (container.state !== 'running') {
            this.say(container.state === 'paused' ? `${container.name} is paused. Resume it first.` : `${container.name} is still starting`, 5);
            return;
        }
        const choice = this._settings.get_string('container-shell');
        try {
            const shell = await this._findShell(container.id, choice === 'auto' ? ['bash', 'sh'] : [choice]);
            if (!shell) {
                this.say(choice === 'auto' ? `${container.name} has no shell in its image` : `${container.name} has no ${choice}`, 5);
                return;
            }
            this._openTerminal(`Shell: ${container.name}`,
                Terminal.shellCommand(this.store.socketPath, container.name, shell), false);
        } catch (e) {
            this.fail(e);
        }
    }

    async _findShell(id, shells) {
        const {engine} = this.store;
        for (const shell of shells) {
            // eslint-disable-next-line no-await-in-loop
            const found = await Promise.all(SHELL_PATHS[shell].map(path => engine.pathExists(id, path)));
            const index = found.indexOf(true);
            if (index >= 0) // Only the usual folders are certain to be in PATH.
                return index < 2 ? shell : SHELL_PATHS[shell][index];
        }
        return null;
    }

    openVolumeShell(volume) {
        this._openTerminal(`Volume: ${volume.name}`,
            Terminal.volumeCommand(this.store.socketPath, volume.name), false);
    }

    // Images and volumes

    _refuseIfUsed(item) {
        if (!item.usedBy.length)
            return false;
        this.say(`In use by ${Format.nameList(item.usedBy)}. Remove ${item.usedBy.length === 1 ? 'that' : 'those'} first.`, 6);
        return true;
    }

    askRemoveImage(image) {
        if (this._refuseIfUsed(image))
            return;
        const more = image.tags.length - 1;
        const text = more > 0 ? `Remove ${image.name} and its ${more} other tag${more > 1 ? 's' : ''}?` : `Remove ${image.name}?`;
        this._ask(text, 'Remove', async () => {
            this.say(`Removing ${image.name}…`, 0);
            try {
                // Docker refuses to delete a multi-tag image by ID; the last tag takes the image along.
                for (const reference of image.tags.length ? image.tags : [image.id]) {
                    // eslint-disable-next-line no-await-in-loop
                    await this.store.engine.request('DELETE', `/images/${encodeURIComponent(reference)}`, {timeout: 0});
                }
                this.say(`${image.name} removed`);
            } catch (e) {
                this.fail(e);
            }
        });
    }

    askRemoveVolume(volume) {
        if (this._refuseIfUsed(volume))
            return;
        this._ask(`Remove ${volume.name} and all data in it?`, 'Remove', async () => {
            try {
                await this.store.engine.request('DELETE', `/volumes/${encodeURIComponent(volume.name)}`, {timeout: 0});
                this.say(`${volume.name} removed`);
            } catch (e) {
                this.fail(e);
            }
        });
    }

    _askPrune() {
        const {store} = this;
        const unused = (store.images ?? []).filter(raw => !Model.image(raw, store.containers).usedBy.length).length;
        if (store.images && !unused) {
            this.say('Every image is in use, so there is nothing to prune');
            return;
        }
        this._ask(`Delete ${unused === 1 ? '1 unused image' : `${unused || 'all'} unused images`}? Volumes are kept.`, 'Prune', async () => {
            this.say('Pruning unused images…', 0);
            try {
                // dangling=false: every unused image, not just untagged ones.
                const reply = await store.engine.request('POST', '/images/prune',
                    {query: {filters: {dangling: ['false']}}, timeout: 0});
                this.say(`Unused images pruned, ${Format.bytes(reply?.SpaceReclaimed ?? 0)} freed`, 5);
            } catch (e) {
                this.fail(e);
            }
        });
    }

    /** Uses the docker CLI, which knows the user's registry logins. */
    async pull(image) {
        const [reference] = image.tags;
        this.say(`Pulling ${reference}…`, 0);
        let process = null;
        try {
            process = Gio.Subprocess.new(Terminal.pullCommand(this.store.socketPath, reference),
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            this._pulls.add(process);
            const [out, err] = await process.communicate_utf8_async(null, this._cancellable);
            if (!process.get_successful())
                throw new Error(err.trim().split('\n').at(-1) || `Could not pull ${reference}`);
            this.say(out.includes('Image is up to date')
                ? `${reference} is already up to date`
                : `${reference} updated. Recreate its containers to use it.`, 6);
        } catch (e) {
            if (!this._gone)
                this.say(e.message, 8);
        } finally {
            this._pulls.delete(process);
        }
    }
});
