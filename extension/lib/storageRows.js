// Image and volume rows.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Format from './format.js';
import {button, buttonRow, column, Fact, icon, label, row, setExpanded, setText} from './widgets.js';

/** `kind` is 'image' or 'volume'; `item` comes from model.js. */
export const StorageRow = GObject.registerClass(
class DockerPanelStorageRow extends St.BoxLayout {
    _init(panel, kind, item) {
        super._init({style_class: 'dp-item', orientation: Clutter.Orientation.VERTICAL});
        this._panel = panel;
        this._kind = kind;
        const content = row('dp-row-content', {x_expand: true});
        this._chevron = icon('right', 14);
        this._chevron.add_style_class_name('dp-dim');
        this._title = label('', '', {x_expand: true});
        this._use = label('', 'dp-dim dp-note');
        this._size = label('', 'dp-size');
        for (const child of [this._chevron, this._title, this._use, this._size])
            content.add_child(child);
        this._main = button('dp-row dp-row-main dp-storage-row',
            () => panel.toggleStorage(kind, this.item), {child: content, x_expand: true});
        this.add_child(this._main);
        this.update(item, false);
    }

    update(item, open) {
        this.item = item;
        const use = item.usedBy.length ? 'In use' : 'Unused';
        const size = Format.bytes(item.size);
        setText(this._title, item.name);
        setText(this._use, use);
        setText(this._size, size);
        this._title.style_class = open ? 'dp-strong' : '';
        this._main.accessible_name = `${item.name}, ${use}, ${size}`;

        if (open !== !!this._detail) {
            setExpanded(this._main, this._chevron, open);
            if (open) {
                this.add_style_class_name('dp-open');
                this._detail = this._kind === 'image' ? this._imageDetail() : this._volumeDetail();
                this.add_child(this._detail);
            } else {
                this.remove_style_class_name('dp-open');
                this._detail.destroy();
                this._detail = null;
            }
        }
        if (this._detail)
            setText(this._usedBy.value, this._usedByText());
    }

    _usedByText() {
        return this.item.usedBy.length ? Format.nameList(this.item.usedBy) : 'No containers';
    }

    _build(facts, actions) {
        const box = column('dp-detail dp-storage-detail');
        const list = column();
        for (const fact of facts) {
            const actor = new Fact(this._panel, fact);
            if (fact.name === 'Used by')
                this._usedBy = actor;
            if (fact.name === 'Platform')
                this._platform = actor;
            list.add_child(actor);
        }
        box.add_child(list);
        box.add_child(buttonRow(actions));
        return box;
    }

    _imageDetail() {
        const {item, _panel: panel} = this;
        const box = this._build([
            {name: 'Image ID', value: `sha256:${Format.shortId(item.id)}`, mono: true, copy: item.id},
            ...item.tags.length > 1 ? [{name: 'Other tags', value: item.tags.slice(1).join(', '), copy: item.tags.join('\n')}] : [],
            {name: 'Used by', value: ''},
            {name: 'Created', value: Format.day(item.created)},
            {name: 'Platform', value: '–'},
        ], [
            ...item.tags.length ? [['Pull latest', () => panel.pull(this.item)]] : [],
            ['Copy inspect', () => panel.copyInspect('images', item.id)],
            ['Remove…', () => panel.askRemoveImage(this.item), true],
        ]);
        const platform = this._platform.value;
        let alive = true;
        platform.connect('destroy', () => (alive = false));
        panel.store.engine.request('GET', `/images/${encodeURIComponent(item.id)}/json`).then(info => {
            if (alive)
                platform.text = [info.Os, info.Architecture, info.Variant].filter(Boolean).join('/');
        }, () => {});
        return box;
    }

    _volumeDetail() {
        const {item, _panel: panel} = this;
        return this._build([
            {name: 'Mount point', value: item.mountpoint, mono: true, copy: item.mountpoint},
            {name: 'Used by', value: ''},
            {name: 'Driver', value: item.driver},
            {name: 'Created', value: Format.day(item.created)},
        ], [
            ['Open shell here', () => panel.openVolumeShell(this.item)],
            ['Copy inspect', () => panel.copyInspect('volumes', item.name)],
            ['Remove…', () => panel.askRemoveVolume(this.item), true],
        ]);
    }
});

/** "› Images 8 ... 5.8 GB" plus its rows. */
export const Section = GObject.registerClass(
class DockerPanelSection extends St.BoxLayout {
    _init(title, onToggle, columns = null) {
        super._init({style_class: 'dp-section', orientation: Clutter.Orientation.VERTICAL});
        const head = row('dp-row-content', {x_expand: true});
        this._title = title;
        this._chevron = icon('right', 14);
        this._count = label('', 'dp-dim dp-note', {x_expand: true});
        this._total = label('', 'dp-dim dp-note');
        head.add_child(this._chevron);
        head.add_child(label(title, 'dp-strong'));
        head.add_child(this._count);
        if (columns) {
            head.add_child(label('CPU', 'dp-cpu dp-dim dp-small'));
            head.add_child(label('Memory', 'dp-memory dp-dim dp-small'));
        } else {
            head.add_child(this._total);
        }
        this._head = button(`dp-row dp-section-head${columns ? ' dp-with-columns' : ''}`, onToggle,
            {child: head, x_expand: true});
        this.list = column('dp-list');
        this.add_child(this._head);
        this.add_child(this.list);
    }

    update(count, total, open) {
        setText(this._count, count);
        setText(this._total, total ?? '');
        this._head.accessible_name = `${this._title}, ${count}`;
        if (open !== this._open) {
            this._open = open;
            this.list.visible = open;
            setExpanded(this._head, this._chevron, open);
        }
    }
});

export const footerButton = (text, onClick, styleClass = 'dp-button') =>
    button(`${styleClass} dp-footer-button`, onClick, {label: text, y_align: Clutter.ActorAlign.CENTER});
