// Rebuilds a `docker run` command from inspect data.
import {shellQuote} from './format.js';

const same = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/** Settings that come from the image itself are left out. `image` may be null. */
export function runCommand(info, image) {
    const config = info.Config ?? {};
    const host = info.HostConfig ?? {};
    const base = image?.Config ?? {};
    const args = ['docker', 'run'];
    const add = (flag, ...values) => values.forEach(v => args.push(flag, String(v)));

    if (config.OpenStdin)
        args.push('-i');
    if (config.Tty)
        args.push('-t');
    if (!config.AttachStdout && !config.OpenStdin)
        args.push('-d');
    if (host.AutoRemove)
        args.push('--rm');
    add('--name', info.Name.replace(/^\//, ''));
    if (config.Hostname && !info.Id.startsWith(config.Hostname) && host.NetworkMode !== 'host')
        add('--hostname', config.Hostname);

    const restart = host.RestartPolicy;
    if (restart?.Name && restart.Name !== 'no')
        add('--restart', restart.MaximumRetryCount ? `${restart.Name}:${restart.MaximumRetryCount}` : restart.Name);

    if (host.NetworkMode && !['default', 'bridge'].includes(host.NetworkMode))
        add('--network', host.NetworkMode);
    for (const [port, bindings] of Object.entries(host.PortBindings ?? {})) {
        const inner = port.replace(/\/tcp$/, '');
        for (const {HostIp: ip, HostPort: outer} of bindings ?? []) {
            const address = ip?.includes(':') ? `[${ip}]` : ip;
            add('-p', [...address ? [address, outer] : outer ? [outer] : [], inner].join(':'));
        }
    }
    if (host.PublishAllPorts)
        args.push('-P');

    add('-v', ...host.Binds ?? []);
    for (const m of host.Mounts ?? []) {
        add('--mount', [`type=${m.Type}`, ...m.Source ? [`source=${m.Source}`] : [], `target=${m.Target}`,
            ...m.ReadOnly ? ['readonly'] : []].join(','));
    }
    for (const [path, options] of Object.entries(host.Tmpfs ?? {}))
        add('--tmpfs', options ? `${path}:${options}` : path);
    add('--volumes-from', ...host.VolumesFrom ?? []);

    add('-e', ...(config.Env ?? []).filter(e => !(base.Env ?? []).includes(e)));
    for (const [key, value] of Object.entries(config.Labels ?? {})) {
        if (base.Labels?.[key] !== value && !key.startsWith('com.docker.compose.'))
            add('-l', `${key}=${value}`);
    }

    if (config.User && config.User !== base.User)
        add('-u', config.User);
    if (config.WorkingDir && config.WorkingDir !== base.WorkingDir)
        add('-w', config.WorkingDir);
    if (host.Privileged)
        args.push('--privileged');
    if (host.ReadonlyRootfs)
        args.push('--read-only');
    if (host.Init)
        args.push('--init');
    add('--cap-add', ...host.CapAdd ?? []);
    add('--cap-drop', ...host.CapDrop ?? []);
    if (!host.Privileged)
        add('--security-opt', ...host.SecurityOpt ?? []);
    for (const d of host.Devices ?? []) {
        add('--device', `${d.PathOnHost}:${d.PathInContainer}` +
            `${d.CgroupPermissions && d.CgroupPermissions !== 'rwm' ? `:${d.CgroupPermissions}` : ''}`);
    }
    for (const r of host.DeviceRequests ?? []) {
        if (r.Capabilities?.flat().includes('gpu'))
            add('--gpus', r.DeviceIDs?.length ? `"device=${r.DeviceIDs.join(',')}"` : r.Count > 0 ? r.Count : 'all');
    }
    add('--group-add', ...host.GroupAdd ?? []);
    add('--add-host', ...host.ExtraHosts ?? []);
    add('--dns', ...host.Dns ?? []);
    for (const [key, value] of Object.entries(host.Sysctls ?? {}))
        add('--sysctl', `${key}=${value}`);
    if (host.Memory)
        add('--memory', host.Memory);
    if (host.NanoCpus)
        add('--cpus', host.NanoCpus / 1e9);
    if (host.PidsLimit > 0)
        add('--pids-limit', host.PidsLimit);
    if (host.ShmSize && host.ShmSize !== 64 * 1024 * 1024)
        add('--shm-size', host.ShmSize);
    if (host.PidMode)
        add('--pid', host.PidMode);
    if (host.IpcMode && !['private', 'shareable'].includes(host.IpcMode))
        add('--ipc', host.IpcMode);

    // --entrypoint takes one word; the rest has to move into the command.
    let command = config.Cmd ?? [];
    const customEntrypoint = !same(config.Entrypoint, base.Entrypoint) && config.Entrypoint?.length;
    if (customEntrypoint) {
        add('--entrypoint', config.Entrypoint[0]);
        command = [...config.Entrypoint.slice(1), ...command];
    } else if (same(command, base.Cmd)) {
        command = [];
    }
    return [...args, config.Image, ...command].map(shellQuote).join(' ');
}
