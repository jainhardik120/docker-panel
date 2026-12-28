// Top processes of one container.
//
// `docker top` runs ps on the host: it shows host PIDs, and its CPU column is
// the average since the process started. Where the processes are visible in our
// own /proc, use that for container PIDs and current CPU usage.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');

const CLOCK_TICKS = 100; // USER_HZ, the same on every Linux architecture
const SHOWN = 8;

async function read(path) {
    const [data] = await Gio.File.new_for_path(path).load_contents_async(null);
    return new TextDecoder().decode(data);
}

export class ProcessSampler {
    constructor(engine, info) {
        this._engine = engine;
        this._id = info.Id;
        this._pid = info.State.Pid;
        this._ticks = new Map();
        this._innerPids = new Map();
        this._time = 0;
        this._visible = null;
    }

    /** Returns {total, processes: [{pid, command, cpu, memory}]}, busiest first. */
    async sample() {
        const list = await this._list();

        // A remote or nested daemon has other PIDs than we do, so check that
        // this PID really belongs to the container.
        this._visible ??= await read(`/proc/${this._pid}/cgroup`).then(t => t.includes(this._id), () => false);
        if (this._visible)
            await this._useProc(list);

        list.sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0) || b.memory - a.memory);
        const processes = list.slice(0, SHOWN);
        if (this._visible)
            await Promise.all(processes.map(p => this._findInnerPid(p)));
        return {total: list.length, processes};
    }

    async _list() {
        const top = columns => this._engine.request('GET', `/containers/${this._id}/top`, {query: {ps_args: columns}});
        if (!this._simplePs) {
            try {
                const reply = await top('-eo pid,pcpu,rss,args');
                return (reply.Processes ?? []).map(([pid, cpu, rss, command]) =>
                    ({hostPid: pid, pid, cpu: Number(cpu), memory: Number(rss) * 1024, command}));
            } catch (e) {
                if (e.kind !== 'http' || e.status === 404)
                    throw e;
                this._simplePs = true; // BusyBox ps, on Alpine hosts, knows no CPU column.
            }
        }
        const reply = await top('-o pid,rss,args');
        return (reply.Processes ?? []).map(([pid, rss, command]) =>
            ({hostPid: pid, pid, cpu: null, memory: parseFloat(rss) * (/m$/.test(rss) ? 1024 ** 2 : 1024), command}));
    }

    async _useProc(list) {
        const now = GLib.get_monotonic_time();
        const seconds = (now - this._time) / 1e6;
        const ticks = new Map();
        await Promise.all(list.map(async p => {
            try {
                const stat = await read(`/proc/${p.hostPid}/stat`);
                // The command name can contain spaces and brackets.
                const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
                const used = Number(fields[11]) + Number(fields[12]);
                const before = this._ticks.get(p.hostPid);
                ticks.set(p.hostPid, used);
                p.cpu = before === undefined ? null : Math.max(0, used - before) / CLOCK_TICKS / seconds * 100;
            } catch {
                p.cpu = null; // It has just ended.
            }
        }));
        this._ticks = ticks;
        this._time = now;
    }

    async _findInnerPid(p) {
        if (!this._innerPids.has(p.hostPid)) {
            const status = await read(`/proc/${p.hostPid}/status`).catch(() => '');
            const pids = status.match(/^NSpid:\s*(.+)$/m)?.[1].trim().split(/\s+/);
            this._innerPids.set(p.hostPid, pids?.at(-1) ?? p.hostPid);
        }
        p.pid = this._innerPids.get(p.hostPid);
    }
}
