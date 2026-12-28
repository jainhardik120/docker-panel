import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import * as Terminal from './lib/terminal.js';

const SHELLS = [['auto', 'Automatic'], ['bash', 'bash'], ['sh', 'sh'], ['zsh', 'zsh']];

export default class DockerPanelPreferences extends ExtensionPreferences {
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_title('Docker panel preferences');
        window.set_default_size(640, 860);

        const page = new Adw.PreferencesPage();
        window.add(page);
        page.add(this._terminalGroup(window, settings));
        page.add(this._previewGroup(window, settings));
        page.add(this._commandsGroup(settings));
        settings.connect('changed', () => this._refreshPreview());
        this._refreshPreview();

        const cancellable = new Gio.Cancellable();
        window.connect('close-request', () => {
            cancellable.cancel();
            return false;
        });
        const id = await Terminal.systemTerminalId(cancellable);
        const name = Terminal.detectTerminals().find(t => t.id === id)?.name;
        if (name)
            this._systemRow.subtitle = `Whatever Ubuntu opens as its terminal, currently ${name}`;
    }

    _terminalGroup(window, settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Terminal',
            description: 'Used by Logs and Shell. Only terminals installed on this computer are listed.',
        });
        const terminals = Terminal.detectTerminals();
        const options = [
            ['system', 'System default', 'Whatever Ubuntu opens as its terminal'],
            ...terminals.map(t => [t.id, t.name, t.warp ? 'Opens a new Warp tab through a generated tab config' : 'Detected']),
            ['custom', 'Custom command', 'Any other terminal'],
        ];
        // A terminal that was uninstalled stays visible while it is selected.
        const current = settings.get_string('terminal');
        if (!options.some(([id]) => id === current))
            options.splice(-1, 0, [current, current.replace(/\.desktop$/, ''), 'No longer installed']);

        let first = null;
        for (const [id, title, subtitle] of options) {
            const check = new Gtk.CheckButton({valign: Gtk.Align.CENTER, group: first, active: id === current});
            first ??= check;
            check.connect('toggled', () => {
                if (check.active)
                    settings.set_string('terminal', id);
            });
            const row = new Adw.ActionRow({title, subtitle, use_markup: false, activatable_widget: check});
            row.add_prefix(check);
            group.add(row);
            if (id === 'system')
                this._systemRow = row;
        }

        const custom = new Adw.EntryRow({title: 'Terminal command, for example: my-terminal -e {command}'});
        settings.bind('custom-command', custom, 'text', Gio.SettingsBindFlags.DEFAULT);
        const hint = new Adw.ActionRow({
            subtitle: '{command} is replaced with the Docker command. If it is left out, the command is added at the end.',
        });
        for (const row of [custom, hint]) {
            group.add(row);
            const sync = () => (row.visible = settings.get_string('terminal') === 'custom');
            settings.connect('changed::terminal', sync);
            sync();
        }
        return group;
    }

    _previewGroup(window, settings) {
        const group = new Adw.PreferencesGroup();
        const row = new Adw.ActionRow({title: 'Shell will run', use_markup: false, css_classes: ['property'], subtitle_selectable: true});
        const test = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
        row.add_suffix(test);
        group.add(row);

        const choice = () => ({
            choice: settings.get_string('terminal'),
            customCommand: settings.get_string('custom-command'),
        });
        let latest = 0;
        this._refreshPreview = async () => {
            const request = ++latest;
            const shell = settings.get_string('container-shell');
            const argv = Terminal.shellCommand(settings.get_string('socket-path'),
                'portainer', shell === 'auto' ? 'bash' : shell);
            const {choice: terminal, customCommand} = choice();
            let text, ok = true;
            try {
                text = Terminal.describe(await Terminal.plan(terminal, customCommand, argv), argv);
            } catch (e) {
                text = e.message;
                ok = false;
            }
            if (request === latest) {
                row.subtitle = text;
                test.sensitive = ok;
            }
        };

        test.connect('clicked', async () => {
            try {
                await Terminal.open({
                    ...choice(),
                    argv: ['echo', 'Docker panel can open this terminal.'],
                    title: 'Docker panel test',
                    keepOpen: true,
                    spawn: argv => Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE),
                    context: Gdk.Display.get_default().get_app_launch_context(),
                });
                window.add_toast(new Adw.Toast({title: 'Terminal opened', timeout: 2}));
            } catch (e) {
                window.add_toast(new Adw.Toast({title: GLib.markup_escape_text(e.message, -1)}));
            }
        });
        return group;
    }

    _commandsGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'Commands'});
        const shell = new Adw.ComboRow({
            title: 'Shell inside containers',
            subtitle: 'Automatic uses bash if the image has it, otherwise sh',
            model: Gtk.StringList.new(SHELLS.map(([, name]) => name)),
            selected: Math.max(0, SHELLS.findIndex(([id]) => id === settings.get_string('container-shell'))),
        });
        shell.connect('notify::selected', () => settings.set_string('container-shell', SHELLS[shell.selected][0]));
        group.add(shell);

        const lines = new Adw.SpinRow({
            title: 'Log lines to show first',
            subtitle: 'New lines continue to follow after these',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 100000, step_increment: 50, page_increment: 500}),
        });
        settings.bind('log-lines', lines, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(lines);
        return group;
    }
}
