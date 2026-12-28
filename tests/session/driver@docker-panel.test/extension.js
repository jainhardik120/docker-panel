// TEST ONLY. Lets run.sh evaluate JavaScript inside the throwaway session.
// Never install this in a real session.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const IFACE = '<node><interface name="test.Driver"><method name="Eval"><arg type="s" direction="in"/><arg type="s" direction="out"/></method></interface></node>';
const UUID = 'docker-panel@jainhardik120';

const T = {
    Main, St, Clutter, Gio, GLib,
    get ext() { return Main.extensionManager.lookup(UUID); },
    get obj() { return this.ext.stateObj; },
    get panel() { return this.obj._panel; },
    get store() { return this.obj._store; },
    get menu() { return this.obj._indicator.menu; },
    sleep: ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { resolve(); return false; })),
    async until(fn, ms = 15000) {
        for (let t = 0; t < ms; t += 50) {
            if (fn()) return true;
            await this.sleep(50);
        }
        throw new Error(`timed out waiting for ${fn}`);
    },
    find(actor, test, out = []) {
        if (!actor.visible) return out;
        if (test(actor)) out.push(actor);
        actor.get_children().forEach(c => this.find(c, test, out));
        return out;
    },
    texts(actor = this.panel) { return this.find(actor, a => a instanceof St.Label && a.text).map(a => a.text); },
    // Buttons by accessible name or label.
    button(name, root = this.panel) {
        const all = this.find(root, a => a instanceof St.Button);
        const hit = all.find(b => b.label === name || b.accessible_name === name) ?? all.find(b => (b.accessible_name ?? '').startsWith(`${name},`));
        if (!hit) throw new Error(`no button "${name}" among ${all.map(b => b.label || b.accessible_name)}`);
        return hit;
    },
    click(name, root) { const b = this.button(name, root); if (!b.reactive) throw new Error(`${name} is not reactive`); b.emit('clicked', 1); },
    get status() { return this.panel._status.text; },
    clipboard: () => new Promise(resolve => St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_c, text) => resolve(text))),
    async shot(path) {
        const file = Gio.File.new_for_path(path);
        const stream = file.replace(null, false, 0, null);
        const s = new Shell.Screenshot();
        await new Promise((resolve, reject) => s.screenshot(false, stream, (o, res) => { try { o.screenshot_finish(res); resolve(); } catch (e) { reject(e); } }));
        stream.close(null);
    },
};

export default class extends Extension {
    enable() {
        this._impl = Gio.DBusExportedObject.wrapJSObject(IFACE, {
            async EvalAsync([code], invocation) {
                let out;
                try {
                    const run = new (Object.getPrototypeOf(async () => {}).constructor)('T', code);
                    out = JSON.stringify(await run(T)) ?? 'null';
                } catch (e) {
                    out = `ERROR ${e.message}\n${e.stack}`;
                }
                invocation.return_value(new GLib.Variant('(s)', [out]));
            },
        });
        this._impl.export(Gio.DBus.session, '/test/Driver');
        this._name = Gio.bus_own_name(Gio.BusType.SESSION, 'test.Driver', 0, null, null, null);
    }

    disable() {
        this._impl.unexport();
        Gio.bus_unown_name(this._name);
    }
}
