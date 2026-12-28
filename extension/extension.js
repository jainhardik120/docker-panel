import Clutter from 'gi://Clutter';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {Panel} from './lib/panel.js';
import {Store} from './lib/store.js';
import {icon, setIconFolder} from './lib/widgets.js';

export default class DockerPanelExtension extends Extension {
    enable() {
        setIconFolder(this.dir.get_child('icons'));
        this._settings = this.getSettings();
        this._start();
        // The store and the panel belong to one socket, so start over.
        this._settings.connectObject('changed::socket-path', () => {
            this._stop();
            this._start();
        }, this);
    }

    disable() {
        this._settings.disconnectObject(this);
        this._stop();
        this._settings = null;
        setIconFolder(null);
    }

    _start() {
        this._store = new Store(this._settings.get_string('socket-path'));

        this._indicator = new PanelMenu.Button(0.5, 'Docker Panel');
        const box = new St.BoxLayout({style_class: 'panel-status-menu-box dp-indicator'});
        const image = icon('container', 16);
        image.style_class = 'system-status-icon';
        this._count = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        box.add_child(image);
        box.add_child(this._count);
        this._indicator.add_child(box);

        const {menu} = this._indicator;
        menu.box.add_style_class_name('dp-menu');
        this._panel = new Panel({
            store: this._store,
            settings: this._settings,
            close: () => menu.close(),
            openPreferences: () => this.openPreferences(),
        });
        menu.box.add_child(this._panel);
        menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._panel.opened();
            else
                this._panel.closed();
        });
        menu.actor.connect('captured-event', (_actor, event) =>
            event.type() === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape &&
            this._panel.escape() ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE);

        // GNOME limits the height only when a menu opens; the screen can change after that.
        global.display.connectObject('workareas-changed', () => this._limitHeight(), this);

        this._store.connectObject('count', () => this._syncCount(), this);
        this._syncCount();
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    _stop() {
        this._store.disconnectObject(this);
        global.display.disconnectObject(this);
        // GNOME logs errors when a menu goes away with its animation or layout unfinished.
        const {menu} = this._indicator;
        if (menu.isOpen)
            menu.actor.get_allocation_box();
        menu.close({animate: false});
        this._indicator.destroy();
        this._store.destroy();
        this._indicator = this._panel = this._count = this._store = null;
    }

    _limitHeight() {
        const {menu} = this._indicator;
        if (!menu.isOpen)
            return;
        const {height} = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        const {scale_factor: scale} = St.ThemeContext.get_for_stage(global.stage);
        const margins = menu.actor.margin_top + menu.actor.margin_bottom;
        menu.actor.style = `max-height: ${Math.round((height - margins) / scale)}px;`;
    }

    _syncCount() {
        const {running} = this._store;
        this._count.text = running === null ? '–' : `${running}`;
        this._indicator.accessible_name = running === null
            ? 'Docker is not available' : `Docker, ${running} running`;
    }
}
