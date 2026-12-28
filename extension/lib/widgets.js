// Small building blocks for the panel.
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

let iconFolder = null;
export const setIconFolder = folder => (iconFolder = folder);

export const gicon = name => Gio.FileIcon.new(iconFolder.get_child(`dp-${name}-symbolic.svg`));

export const icon = (name, size) =>
    new St.Icon({gicon: gicon(name), icon_size: size, y_align: Clutter.ActorAlign.CENTER});

export function label(text, styleClass = '', props = {}) {
    const actor = new St.Label({text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER, ...props});
    actor.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return actor;
}

export const row = (styleClass = '', props = {}) =>
    new St.BoxLayout({style_class: styleClass, ...props});

export const column = (styleClass = '', props = {}) =>
    new St.BoxLayout({style_class: styleClass, orientation: Clutter.Orientation.VERTICAL, ...props});

function scrollTo(actor) {
    for (let parent = actor.get_parent(); parent; parent = parent.get_parent()) {
        if (parent instanceof St.ScrollView) {
            ensureActorVisibleInScrollView(parent, actor);
            return;
        }
    }
}

export function button(styleClass, onClick, props = {}) {
    const actor = new St.Button({
        style_class: styleClass,
        can_focus: true,
        track_hover: true,
        reactive: true,
        ...props,
    });
    actor.connect('clicked', onClick);
    actor.connect('key-focus-in', () => scrollTo(actor));
    return actor;
}

export function setBusy(actor, busy) {
    actor.reactive = !busy;
    actor.can_focus = !busy;
    actor.opacity = busy ? 110 : 255;
}

/** Tells screen readers whether a row is open. */
export function setExpanded(actor, chevron, open) {
    chevron.gicon = gicon(open ? 'down' : 'right');
    if (open)
        actor.add_accessible_state(Atk.StateType.EXPANDED);
    else
        actor.remove_accessible_state(Atk.StateType.EXPANDED);
}

export function setText(actor, text) {
    if (actor.text !== text)
        actor.text = text;
}

/** Line graph of the last 60 seconds. */
const Graph = GObject.registerClass(
class DockerPanelGraph extends St.DrawingArea {
    _init(styleClass) {
        super._init({style_class: `dp-graph ${styleClass}`, x_expand: true});
        this._points = [];
    }

    /** points: [{time, value}], times in microseconds. */
    setPoints(points, floor) {
        this._points = points;
        this._floor = floor;
        this.queue_repaint();
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        const points = this._points;
        if (points.length > 1) {
            const {scale_factor: scale} = St.ThemeContext.get_for_stage(global.stage);
            const pad = 2 * scale;
            const now = points.at(-1).time;
            const values = points.map(p => p.value);
            const [low, high] = this._floor(Math.min(...values), Math.max(...values));
            const color = this.get_theme_node().get_foreground_color();
            cr.setSourceRGBA(color.red / 255, color.green / 255, color.blue / 255, color.alpha / 255);
            cr.setLineWidth(1.8 * scale);
            cr.setLineJoin(1);
            cr.rectangle(0, 0, width, height);
            cr.clip();
            for (const {time, value} of points) {
                cr.lineTo(width - (now - time) / 60e6 * width,
                    height - pad - (value - low) / (high - low) * (height - 2 * pad));
            }
            cr.stroke();
        }
        cr.$dispose();
    }
});

/** Title, current value, graph and a note. */
export const Meter = GObject.registerClass(
class DockerPanelMeter extends St.BoxLayout {
    _init(title, styleClass, note, range) {
        super._init({
            style_class: 'dp-card dp-meter',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._range = range;
        this._value = label('–', 'dp-meter-value');
        this._note = label(note, 'dp-dim dp-small');
        this._graph = new Graph(styleClass);
        const head = row();
        head.add_child(label(title, 'dp-dim dp-small', {x_expand: true}));
        head.add_child(this._value);
        this.add_child(head);
        this.add_child(this._graph);
        this.add_child(this._note);
    }

    update(text, points, note) {
        setText(this._value, text);
        setText(this._note, note);
        this._graph.setPoints(points, this._range);
    }
});

/** "Name  value  [Open] [copy]" */
export const Fact = GObject.registerClass(
class DockerPanelFact extends St.BoxLayout {
    _init(panel, {name, value, mono, copy, url, wrap}) {
        super._init({style_class: 'dp-fact'});
        this._timer = 0;
        this.add_child(label(name, 'dp-fact-name dp-dim'));
        this.value = label(value, mono ? 'dp-mono' : '', {x_expand: true});
        if (wrap)
            this.value.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        this.add_child(this.value);
        if (url)
            this.add_child(button('dp-button dp-pill', () => panel.openUrl(url), {label: 'Open', accessible_name: `Open ${url}`, y_align: Clutter.ActorAlign.CENTER}));
        if (copy) {
            const image = icon('copy', 14);
            const what = name || 'Value';
            this.add_child(button('dp-icon-button dp-copy', () => {
                panel.copy(copy, what);
                image.gicon = gicon('check');
                this._clearTimer();
                this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2600, () => {
                    this._timer = 0;
                    image.gicon = gicon('copy');
                    return GLib.SOURCE_REMOVE;
                });
            }, {child: image, accessible_name: `Copy ${what.toLowerCase()}`, y_align: Clutter.ActorAlign.CENTER}));
        }
        this.connect('destroy', () => this._clearTimer());
    }

    _clearTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }
});

/** Equal-width text buttons: [[label, onClick, isDanger]] */
export function buttonRow(actions) {
    const box = row('dp-button-row');
    box.layout_manager.homogeneous = true;
    for (const [text, onClick, danger] of actions) {
        box.add_child(button(`dp-button${danger ? ' dp-danger' : ''}`, onClick,
            {label: text, x_expand: true}));
    }
    return box;
}
