// Finds terminals and builds the command that opens one.
// Used by both GNOME Shell and the preferences window, so no Shell imports.
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';

import {joinCommand} from './format.js';
import {DEFAULT_SOCKET} from './engine.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async', 'communicate_utf8_finish');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

// What each terminal expects in front of a command.
const TERMINALS = [
    ['org.gnome.Ptyxis.desktop', 'Ptyxis', ['ptyxis', '--']],
    ['org.gnome.Console.desktop', 'Console', ['kgx', '--']],
    ['org.gnome.Terminal.desktop', 'GNOME Terminal', ['gnome-terminal', '--']],
    ['com.mitchellh.ghostty.desktop', 'Ghostty', ['ghostty', '-e']],
    ['kitty.desktop', 'kitty', ['kitty', '--']],
    ['Alacritty.desktop', 'Alacritty', ['alacritty', '-e']],
    ['org.wezfurlong.wezterm.desktop', 'WezTerm', ['wezterm', 'start', '--']],
    ['org.codeberg.dnkl.foot.desktop', 'foot', ['foot', '--']],
    ['org.kde.konsole.desktop', 'Konsole', ['konsole', '-e']],
    ['com.gexperts.Tilix.desktop', 'Tilix', ['tilix', '-e']],
    ['xfce4-terminal.desktop', 'Xfce Terminal', ['xfce4-terminal', '-x']],
    ['terminator.desktop', 'Terminator', ['terminator', '-x']],
    ['debian-xterm.desktop', 'XTerm', ['xterm', '-e']],
];

// Warp ignores commands on its command line and in its links. Each build has
// its own link scheme and data folder.
const WARP = {
    'dev.warp.Warp.desktop': {scheme: 'warp', folder: 'warp-terminal'},
    'dev.warp.WarpPreview.desktop': {scheme: 'warppreview', folder: 'warp-terminal-preview'},
    'dev.warp.WarpOss.desktop': {scheme: 'warposs', folder: 'warp-oss'},
};

const TAB_CONFIG = 'docker_panel';
// Warp reads the file when it handles the link, which can take a while on a
// cold start. A second launch in that time gets its own file.
const TAB_CONFIG_BUSY_US = 60 * 1e6;
const TAB_CONFIG_SLOTS = 8;
const slotUsed = new Map();

const appInfo = id => {
    try {
        return GioUnix.DesktopAppInfo.new(id);
    } catch {
        return null;
    }
};

export function detectTerminals() {
    const warp = Object.keys(WARP).map(id => [id, appInfo(id)]).filter(([, app]) => app)
        .map(([id, app]) => ({id, name: app.get_name(), warp: true}));
    const others = TERMINALS.filter(([, , [program]]) => GLib.find_program_in_path(program))
        .map(([id, name]) => ({id, name, warp: false}));
    return [...warp, ...others];
}

/** Desktop file ID of the system default terminal, or null if unknown. */
export async function systemTerminalId(cancellable = null) {
    if (!GLib.find_program_in_path('xdg-terminal-exec'))
        return null;
    try {
        const process = Gio.Subprocess.new(['xdg-terminal-exec', '--print-id'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const [out] = await process.communicate_utf8_async(null, cancellable);
        // The ID can carry an action, as in "org.gnome.Ptyxis.desktop:new-window".
        return out.trim().split(':')[0] || null;
    } catch {
        return null;
    }
}

function fillTemplate(template, argv) {
    const [, words] = GLib.shell_parse_argv(template);
    if (!words.some(w => w.includes('{command}')))
        return [...words, ...argv];
    return words.flatMap(w => w === '{command}' ? argv : [w.replaceAll('{command}', () => joinCommand(argv))]);
}

/**
 * Work out how to run argv in the chosen terminal.
 * Returns {argv} or {warp: desktopId}. Throws with a message for the user.
 */
export async function plan(choice, customCommand, argv, cancellable = null) {
    if (choice === 'custom') {
        if (!customCommand.trim())
            throw new Error('Enter a custom terminal command in the preferences first');
        try {
            return {argv: fillTemplate(customCommand, argv)};
        } catch {
            throw new Error('The custom terminal command has unbalanced quotes');
        }
    }

    if (choice === 'system') {
        const id = await systemTerminalId(cancellable);
        if (WARP[id])
            return {warp: id};
        if (GLib.find_program_in_path('xdg-terminal-exec'))
            return {argv: ['xdg-terminal-exec', ...argv]};
        const first = detectTerminals().find(t => !t.warp);
        if (!first)
            throw new Error('No terminal found. Choose one in the preferences.');
        choice = first.id;
    }

    if (WARP[choice]) {
        if (!appInfo(choice))
            throw new Error('Warp is no longer installed. Choose another terminal in the preferences.');
        return {warp: choice};
    }
    const known = TERMINALS.find(([id]) => id === choice);
    if (!known || !GLib.find_program_in_path(known[2][0]))
        throw new Error('The chosen terminal is no longer installed. Choose another in the preferences.');
    return {argv: [...known[2], ...argv]};
}

const warpLink = (id, slot) => `${WARP[id].scheme}://tab_config/${slot}`;

/** The plan as text, for the preferences window. */
export function describe(result, argv) {
    return result.warp
        ? `xdg-open ${warpLink(result.warp, TAB_CONFIG)}\nTab startup command: ${joinCommand(argv)}`
        : joinCommand(result.argv);
}

const tomlString = text => `"${text.replace(/[\\"]/g, '\\$&').replace(/[\x00-\x1f\x7f]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;

export function tabConfig(title, argv) {
    return `# Written by the Docker Panel extension and replaced on every use.
name = "Docker panel"
title = ${tomlString(title)}

[[panes]]
id = "main"
type = "terminal"
directory = "~"
commands = [${tomlString(joinCommand(argv))}]
`;
}

function claimSlot(id) {
    const now = GLib.get_monotonic_time();
    const names = Array.from({length: TAB_CONFIG_SLOTS}, (_, i) => i ? `${TAB_CONFIG}_${i + 1}` : TAB_CONFIG);
    const used = name => slotUsed.get(`${id}/${name}`) ?? -Infinity;
    const slot = names.find(n => now - used(n) > TAB_CONFIG_BUSY_US) ??
        names.reduce((a, b) => used(a) <= used(b) ? a : b);
    slotUsed.set(`${id}/${slot}`, now);
    return slot;
}

async function openWarp(id, title, argv, context) {
    const slot = claimSlot(id);
    const folder = GLib.build_filenamev([GLib.get_user_data_dir(), WARP[id].folder, 'tab_configs']);
    GLib.mkdir_with_parents(folder, 0o755);
    const file = Gio.File.new_for_path(GLib.build_filenamev([folder, `${slot}.toml`]));
    await file.replace_contents_bytes_async(new TextEncoder().encode(tabConfig(title, argv)),
        null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    appInfo(id).launch_uris([warpLink(id, slot)], context);
}

/**
 * Open a terminal. `spawn(argv)` starts a program and `context` is the
 * Gio.AppLaunchContext for apps; Shell and the preferences have their own.
 * `keepOpen` waits for Enter after the command ends; Warp tabs stay open anyway.
 */
export async function open({choice, customCommand, argv, title, keepOpen, spawn, context = null, cancellable = null}) {
    const wrapped = keepOpen
        ? ['sh', '-c', '"$@"; printf "\\n[Finished. Press Enter to close.]"; read -r _', 'sh', ...argv]
        : argv;
    const result = await plan(choice, customCommand, wrapped, cancellable);
    if (result.warp)
        await openWarp(result.warp, title, argv, context);
    else
        spawn(result.argv);
    return result;
}

// The docker CLI, pointed at the same daemon as the panel.
const docker = socket => socket === DEFAULT_SOCKET ? ['docker'] : ['docker', '-H', `unix://${socket}`];

export const logsCommand = (socket, name, lines) =>
    [...docker(socket), 'logs', '-f', '--tail', String(lines), name];
export const shellCommand = (socket, name, shell) => [...docker(socket), 'exec', '-it', name, shell];
export const volumeCommand = (socket, name) =>
    [...docker(socket), 'run', '--rm', '-it', '-v', `${name}:/volume`, '-w', '/volume', 'busybox', 'sh'];
export const pullCommand = (socket, reference) => [...docker(socket), 'pull', reference];
