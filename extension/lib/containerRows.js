// Rows for containers and Compose projects.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Format from './format.js';
import * as Model from './model.js';
import {ProcessSampler} from './processes.js';
import {button, buttonRow, column, Fact, gicon, icon, label, Meter, row, setBusy, setExpanded, setText} from './widgets.js';

/** The clickable line shared by containers and projects. */
const HeaderRow = GObject.registerClass(
class DockerPanelHeaderRow extends St.BoxLayout {
    _init(onToggle, onQuick) {
        super._init({style_class: 'dp-row', reactive: true, track_hover: true});
        const content = row('dp-row-content', {x_expand: true});
        this._chevron = icon('right', 14);
        this._chevron.add_style_class_name('dp-dim');
        this._dot = new St.Widget({style_class: 'dp-dot', y_align: Clutter.ActorAlign.CENTER});
        this.title = label('', '', {x_expand: true});
        this._cpu = label('', 'dp-cpu');
        this._memory = label('', 'dp-memory');
        this._note = label('', 'dp-dim dp-note');
        for (const child of [this._chevron, this._dot, this.title, this._cpu, this._memory, this._note])
            content.add_child(child);
        this.main = button('dp-row-main', onToggle, {child: content, x_expand: true});
        this._quickIcon = icon('start-solid', 15);
        this.quick = button('dp-icon-button dp-quick', onQuick,
            {child: this._quickIcon, y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.main);
        this.add_child(this.quick);
    }

    update({text, name, state, live, strong, note, usage}) {
        setText(this.title, text);
        if (this._state !== state) {
            this._state = state;
            this._dot.style_class = `dp-dot dp-${state}`;
        }
        this.title.style_class = strong ? 'dp-strong' : '';
        const showUsage = live && !note;
        this._cpu.visible = this._memory.visible = showUsage;
        this._note.visible = !showUsage;
        if (showUsage) {
            setText(this._cpu, Format.percent(state === 'paused' ? 0 : usage?.now.cpu));
            setText(this._memory, Format.bytes(usage?.now.memory));
        } else {
            setText(this._note, note);
        }
        if (this._live !== live) {
            this._live = live;
            this._quickIcon.gicon = gicon(live ? 'stop-solid' : 'start-solid');
        }
        this.quick.accessible_name = `${live ? 'Stop' : 'Start'} ${name}`;
        this.main.accessible_name = `${name}, ${note || state}`;
    }

    setOpen(open) {
        setExpanded(this.main, this._chevron, open);
    }
});

export const ContainerRow = GObject.registerClass(
class DockerPanelContainerRow extends St.BoxLayout {
    _init(panel, container) {
        super._init({style_class: 'dp-item', orientation: Clutter.Orientation.VERTICAL});
        this._panel = panel;
        this._detail = null;
        this._header = new HeaderRow(
            () => panel.toggleContainer(this.container.id),
            () => panel.act(this.container.live ? 'stop' : 'start', [this.container]));
        this.add_child(this._header);
        this.update(container, container.name);
    }

    update(container, text) {
        this.container = container;
        this._text = text;
        const busy = this._panel.busy.has(container.id);
        if (busy !== this._busy) {
            this._busy = busy;
            setBusy(this._header.quick, busy);
        }
        this.updateUsage();

        const open = this._panel.openContainer === container.id;
        if (open !== !!this._detail) {
            this._header.setOpen(open);
            if (open) {
                this.add_style_class_name('dp-open');
                this._detail = new ContainerDetail(this._panel, container);
                this.add_child(this._detail);
            } else {
                this.remove_style_class_name('dp-open');
                this._detail.destroy();
                this._detail = null;
            }
        }
        this._detail?.update(container);
    }

    updateUsage() {
        const {container} = this;
        const usage = this._panel.store.usage.get(container.id);
        this._header.update({
            text: this._text,
            name: container.name,
            state: container.state,
            live: container.live,
            strong: container.live,
            note: container.live ? '' : Model.exitNote(container),
            usage,
        });
        this._detail?.updateUsage(usage);
    }
});

const ContainerDetail = GObject.registerClass(
class DockerPanelContainerDetail extends St.BoxLayout {
    _init(panel, container) {
        super._init({style_class: 'dp-detail', orientation: Clutter.Orientation.VERTICAL});
        this._panel = panel;
        this._container = container;
        this._gone = false;
        this.connect('destroy', () => (this._gone = true));

        this._actions = row('dp-button-row');
        this._actions.layout_manager.homogeneous = true;
        this._meters = row('dp-button-row');
        this._meters.layout_manager.homogeneous = true;
        this._cpu = new Meter('CPU', 'dp-graph-cpu', 'Last 60 seconds',
            (low, high) => [0, Math.max(high * 1.1, 1)]);
        this._memory = new Meter('Memory', 'dp-graph-memory', 'No limit set', (low, high) => {
            // Show small changes, but do not blow up noise to full height.
            const span = Math.max((high - low) * 1.3, high * 0.06, 1);
            const middle = (low + high) / 2;
            return [middle - span / 2, middle + span / 2];
        });
        this._meters.add_child(this._cpu);
        this._meters.add_child(this._memory);

        this._facts = column();
        this._processes = new ProcessList(() => this._sampleProcesses());
        for (const child of [this._actions, this._meters, this._facts, this._processes])
            this.add_child(child);
        this.add_child(buttonRow([
            ['Copy inspect', () => panel.copyInspect('containers', this._container.id)],
            ['Copy run command', () => panel.copyRunCommand(this._container)],
            ['Remove…', () => panel.askRemoveContainers([this._container]), true],
        ]));
    }

    update(container) {
        this._container = container;
        const key = `${container.state}|${this._panel.busy.has(container.id)}`;
        if (key !== this._actionKey) {
            this._actionKey = key;
            this._buildActions();
        }
        this._meters.visible = this._processes.visible = container.live;
        this._load();
    }

    _buildActions() {
        const {_container: c, _panel: panel} = this;
        const act = action => () => panel.act(action, [this._container]);
        const paused = c.state === 'paused';
        const logs = ['Logs', 'logs', () => panel.openLogs(this._container)];
        const actions = c.live ? [
            ['Stop', 'stop', act('stop'), true],
            ['Restart', 'restart', act('restart'), true],
            paused ? ['Resume', 'start', act('unpause'), true] : ['Pause', 'pause', act('pause'), true],
            logs,
            ['Shell', 'shell', () => panel.openShell(this._container)],
        ] : [['Start', 'start', act('start'), true], logs];

        const focused = this._actions.get_children().findIndex(b => b.has_key_focus());
        this._actions.destroy_all_children();
        for (const [text, image, onClick, changesState] of actions) {
            const content = column('dp-action-content', {x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
            const picture = icon(image, 17);
            picture.x_align = Clutter.ActorAlign.CENTER;
            content.add_child(picture);
            content.add_child(label(text, 'dp-small', {x_align: Clutter.ActorAlign.CENTER}));
            const actor = button('dp-button dp-action', onClick, {child: content, x_expand: true, accessible_name: text});
            if (changesState && panel.busy.has(c.id))
                setBusy(actor, true);
            this._actions.add_child(actor);
        }
        if (focused >= 0)
            this._actions.get_child_at_index(Math.min(focused, actions.length - 1)).grab_key_focus();
    }

    async _load() {
        // The list changes for many reasons; inspect only when this container did.
        const {id, state, name} = this._container;
        const key = `${state}|${name}|${this._container.status.replace(/\d+.*/, '')}`;
        if (this._loading || (key === this._inspectKey && this._info)) {
            this._again = this._loading && key !== this._inspectKey;
            this._showStatus();
            return;
        }
        this._loading = true;
        this._inspectKey = key;
        try {
            const info = await this._panel.store.engine.request('GET', `/containers/${id}/json`);
            if (this._gone)
                return;
            if (this._info?.State.Pid !== info.State.Pid)
                this._sampler = null;
            this._info = info;
            this._showFacts();
            this._sampleProcesses();
        } catch (e) {
            if (!this._gone && e.status !== 404)
                this._panel.fail(e);
        } finally {
            this._loading = false;
        }
        if (this._again && !this._gone) {
            this._again = false;
            this._load();
        }
    }

    _statusText() {
        const {_container: c, _info: info} = this;
        const since = c.live && info ? Format.dayTime(info.State.StartedAt) : null;
        if (since) {
            // Docker's own text is only as fresh as the last container event.
            return `${Format.upStatus(c.status, info.State.StartedAt, Date.now() / 1000)}, since ${since}`;
        }
        const ago = c.status.match(/^(Exited \(-?\d+\)) (.+)$/);
        return ago ? `${ago[1]}, ${ago[2]}` : c.status;
    }

    _showStatus() {
        if (this._statusFact)
            setText(this._statusFact.value, this._statusText());
    }

    _showFacts() {
        const {_container: c, _info: info} = this;
        const many = (name, list, none, map) => list.length
            ? list.map((item, i) => ({name: i ? '' : name, ...map(item)}))
            : [{name, value: none}];
        const command = Format.joinCommand(Model.commandArgv(info));
        const facts = [
            {name: 'Status', value: this._statusText()},
            {name: 'Image', value: info.Config.Image, mono: true, copy: info.Config.Image},
            {name: 'Image ID', value: `sha256:${Format.shortId(info.Image)}`, mono: true, copy: info.Image},
            {name: 'Container ID', value: Format.shortId(info.Id), mono: true, copy: info.Id},
            ...many('Ports', Model.ports(info), 'None published', p => ({value: p.text, copy: p.text, url: p.url})),
            ...many('Network', Model.networks(info), 'None', n => ({value: n.text, copy: n.ip})),
            ...c.live ? [{name: 'Network I/O', value: '–', id: 'io'}] : [],
            ...c.project ? [{name: 'Compose project', value: c.project}] : [],
            ...many('Mounts', Model.mounts(info), 'None', m => ({value: m, wrap: true})),
            {name: 'Restart policy', value: Model.restartPolicy(info)},
            {name: 'Command', value: command.replace(/\s*\n\s*/g, ' ') || 'None', mono: true, copy: command},
        ];
        const key = JSON.stringify(facts.slice(1));
        if (key !== this._factsKey) {
            this._factsKey = key;
            const hadFocus = this._facts.contains(global.stage.key_focus);
            this._facts.destroy_all_children();
            this._ioFact = null;
            for (const fact of facts) {
                const actor = new Fact(this._panel, fact);
                this._facts.add_child(actor);
                if (fact.id === 'io')
                    this._ioFact = actor;
            }
            this._statusFact = this._facts.get_first_child();
            if (hadFocus)
                this._actions.get_first_child()?.grab_key_focus();
        }
        this.updateUsage(this._panel.store.usage.get(c.id));
    }

    updateUsage(usage) {
        this._showStatus();
        if (!usage || !this._container.live)
            return;
        const {now, history} = usage;
        const paused = this._container.state === 'paused';
        const limit = this._info?.HostConfig.Memory;
        this._cpu.update(Format.percent(paused ? 0 : now.cpu),
            history.map(h => ({time: h.time, value: h.cpu})), 'Last 60 seconds');
        this._memory.update(Format.bytes(now.memory),
            history.map(h => ({time: h.time, value: h.memory})),
            limit ? `Limit ${Format.bytes(limit)}` : 'No limit set');
        if (this._ioFact) {
            setText(this._ioFact.value, now.rx === null
                ? 'Not counted for this network'
                : `${Format.bytes(now.rx)} in, ${Format.bytes(now.tx)} out`);
        }
        this._sampleProcesses();
    }

    async _sampleProcesses() {
        if (!this._info || !this._container.live || this._sampling)
            return;
        // While collapsed only the number is visible; one look is enough.
        if (!this._processes.open && this._sampler)
            return;
        this._sampling = true;
        this._sampler ??= new ProcessSampler(this._panel.store.engine, this._info);
        try {
            const result = await this._sampler.sample();
            if (!this._gone)
                this._processes.update(result);
        } catch {
            // The container has just stopped; the next event updates the row.
        } finally {
            this._sampling = false;
        }
    }
});

const ProcessList = GObject.registerClass(
class DockerPanelProcessList extends St.BoxLayout {
    _init(onOpen) {
        super._init({style_class: 'dp-card', orientation: Clutter.Orientation.VERTICAL});
        this.open = false;
        const head = row('dp-process-head', {x_expand: true});
        this._chevron = icon('right', 13);
        this._count = label('', 'dp-dim');
        head.add_child(this._chevron);
        head.add_child(label('Top processes', 'dp-strong', {x_expand: true}));
        head.add_child(this._count);
        this._table = column('dp-process-table', {visible: false});
        this._table.add_child(this._line(['PID', 'Command', 'CPU', 'Memory'], 'dp-dim'));
        this._lines = [];
        const toggle = button('dp-process-toggle', () => {
            this.open = !this.open;
            this._table.visible = this.open;
            setExpanded(toggle, this._chevron, this.open);
            if (this.open)
                onOpen();
        }, {child: head, x_expand: true, accessible_name: 'Top processes'});
        this.add_child(toggle);
        this.add_child(this._table);
    }

    _line(texts, styleClass = '') {
        const line = row(`dp-process ${styleClass}`);
        const classes = ['dp-process-pid', styleClass ? '' : 'dp-mono', 'dp-process-cpu', 'dp-process-memory'];
        line.cells = texts.map((text, i) => label(text, classes[i], {x_expand: i === 1}));
        line.cells.forEach(cell => line.add_child(cell));
        return line;
    }

    update({total, processes}) {
        setText(this._count, `${total}`);
        while (this._lines.length > processes.length)
            this._lines.pop().destroy();
        processes.forEach((p, i) => {
            if (!this._lines[i]) {
                this._lines[i] = this._line(['', '', '', '']);
                this._table.add_child(this._lines[i]);
            }
            [p.pid, p.command, Format.percent(p.cpu), Format.bytes(p.memory)]
                .forEach((text, c) => setText(this._lines[i].cells[c], text));
        });
    }
});

export const ProjectRow = GObject.registerClass(
class DockerPanelProjectRow extends St.BoxLayout {
    _init(panel, project) {
        super._init({style_class: 'dp-item', orientation: Clutter.Orientation.VERTICAL});
        this._panel = panel;
        this._project = project;
        this._header = new HeaderRow(() => panel.toggleProject(project), () => {
            const live = this._children.filter(c => c.live);
            if (live.length)
                panel.act('stop', live, project);
            else
                panel.act('start', this._children, project);
        });
        this._actions = buttonRow([
            ['Start all', () => panel.act('start', this._children.filter(c => !c.live), project)],
            ['Stop all', () => panel.act('stop', this._children.filter(c => c.live), project)],
            ['Remove all…', () => panel.askRemoveContainers(this._children, project), true],
        ]);
        this._actions.add_style_class_name('dp-project-actions');
        this.list = column('dp-children');
        this.rows = new Map(); // filled by the panel
        this.add_child(this._header);
        this.add_child(this._actions);
        this.add_child(this.list);
    }

    update(children) {
        this._children = children;
        const live = children.some(c => c.live);
        const busy = children.some(c => this._panel.busy.has(c.id));
        this._header.update({
            text: this._project,
            name: `project ${this._project}`,
            state: live ? 'running' : 'exited',
            live,
            strong: true,
            note: Model.groupNote(children),
        });
        if (busy !== this._busy) {
            this._busy = busy;
            setBusy(this._header.quick, busy);
            this._actions.get_children().forEach(b => setBusy(b, busy));
        }
        const open = this._panel.openProjects.has(this._project);
        if (open !== this._open) {
            this._open = open;
            this._header.setOpen(open);
            this._actions.visible = this.list.visible = open;
        }
        return open;
    }

    updateUsage() {
        for (const actor of this.rows.values())
            actor.updateUsage();
    }
});
