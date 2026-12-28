// Pure functions that turn Docker API data into what the panel shows.

const PROJECT_LABEL = 'com.docker.compose.project';
const LIVE = new Set(['running', 'paused', 'restarting']);

// Published TCP ports that never speak HTTP. Everything else gets "Open".
const NOT_WEB = new Set([21, 22, 23, 25, 53, 110, 143, 389, 465, 587, 636, 993, 995, 1433, 1521,
    1883, 2049, 3306, 5432, 5672, 6379, 8883, 9042, 9092, 11211, 27017]);
const HTTPS = new Set([443, 8443, 9443]);

export function container(raw) {
    // Legacy links add extra names such as /other/alias.
    const names = (raw.Names ?? []).map(n => n.replace(/^\//, ''));
    const name = names.find(n => !n.includes('/')) ?? names[0] ?? raw.Id.slice(0, 12);
    return {
        id: raw.Id,
        name,
        state: raw.State,
        live: LIVE.has(raw.State),
        status: (raw.Status || raw.State).replace(/\b(About|Less)\b/, w => w.toLowerCase()),
        project: raw.Labels?.[PROJECT_LABEL] || null,
        image: raw.Image,
        imageId: raw.ImageID,
        volumes: (raw.Mounts ?? []).filter(m => m.Type === 'volume').map(m => m.Name),
    };
}

/** Short text for rows without usage: "Exited (137)", "Created". */
export function exitNote(c) {
    return c.status.match(/^Exited \(-?\d+\)/)?.[0] ?? c.status.replace(/ .*ago$/, '');
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, {numeric: true});
const liveFirst = (a, b) => b.live - a.live || byName(a, b);

/**
 * Ordered rows: running first, single containers before projects.
 * Returns {container} and {project, children} entries.
 */
export function arrange(containers, query = '') {
    if (query)
        return containers.filter(c => matches(c.name, query)).sort(liveFirst).map(c => ({container: c}));

    const projects = new Map();
    const single = [];
    for (const c of containers) {
        if (!c.project)
            single.push(c);
        else if (projects.has(c.project))
            projects.get(c.project).push(c);
        else
            projects.set(c.project, [c]);
    }
    const groups = [...projects].map(([name, children]) =>
        ({name, live: children.some(c => c.live), children: children.sort(liveFirst)})).sort(liveFirst);
    const entries = [
        ...single.sort(liveFirst).map(c => ({live: c.live, container: c})),
        ...groups.map(g => ({live: g.live, project: g.name, children: g.children})),
    ];
    return [...entries.filter(e => e.live), ...entries.filter(e => !e.live)];
}

export const matches = (text, query) => text.toLowerCase().includes(query);

export function groupNote(children) {
    const up = children.filter(c => c.live).length;
    const total = `${children.length} container${children.length === 1 ? '' : 's'}`;
    if (!up)
        return `${total}, ${children.length === 1 ? 'stopped' : 'all stopped'}`;
    return `${total}, ${up === children.length && up > 1 ? 'all' : up} running`;
}

export function childLabel(project, name) {
    return name.startsWith(`${project}-`) && name.length > project.length + 1
        ? name.slice(project.length + 1) : name;
}

export function image(raw, containers) {
    const tags = (raw.RepoTags ?? []).filter(t => t !== '<none>:<none>');
    return {
        id: raw.Id,
        tags,
        name: tags[0] ?? `<untagged> ${raw.Id.replace(/^sha256:/, '').slice(0, 12)}`,
        size: raw.Size,
        created: raw.Created,
        usedBy: containers.filter(c => c.imageId === raw.Id).map(c => c.name),
    };
}

export function volume(raw, containers) {
    return {
        name: raw.Name,
        driver: raw.Driver,
        mountpoint: raw.Mountpoint,
        created: raw.CreatedAt,
        usedBy: containers.filter(c => c.volumes.includes(raw.Name)).map(c => c.name),
    };
}

/** One usage sample. `previous` is the raw reply of the sample before it. */
export function usage(raw, previous) {
    const mem = raw.memory_stats ?? {};
    // Page cache can be reclaimed at any time; `docker stats` leaves it out too.
    const cache = mem.stats?.inactive_file ?? mem.stats?.total_inactive_file ?? 0;
    const networks = raw.networks ? Object.values(raw.networks) : null;

    let cpu = null;
    if (previous) {
        const used = raw.cpu_stats.cpu_usage.total_usage - previous.cpu_stats.cpu_usage.total_usage;
        const system = (raw.cpu_stats.system_cpu_usage ?? 0) - (previous.cpu_stats.system_cpu_usage ?? 0);
        // A restart resets the counters.
        if (system > 0 && used >= 0)
            cpu = used / system * (raw.cpu_stats.online_cpus || 1) * 100;
    }
    return {
        cpu,
        memory: Math.max(0, (mem.usage ?? 0) - (cache < (mem.usage ?? 0) ? cache : 0)),
        rx: networks ? networks.reduce((sum, n) => sum + n.rx_bytes, 0) : null,
        tx: networks ? networks.reduce((sum, n) => sum + n.tx_bytes, 0) : null,
    };
}

/** Published ports from an inspect reply, without the IPv6 duplicates. */
export function ports(info) {
    const active = info.NetworkSettings?.Ports ?? {};
    const source = Object.keys(active).length ? active : info.HostConfig?.PortBindings ?? {};
    const running = info.State?.Running;
    const seen = new Set();
    const result = [];
    for (const [key, bindings] of Object.entries(source)) {
        const [privatePort, protocol] = key.split('/');
        for (const {HostIp: ip, HostPort: port} of bindings ?? []) {
            const any = !ip || ip === '0.0.0.0' || ip === '::';
            const from = `${any ? '' : `${ip.includes(':') ? `[${ip}]` : ip}:`}${port || 'random'}`;
            const text = `${from} → ${key}`;
            if (seen.has(text))
                continue;
            seen.add(text);
            const inner = Number(privatePort);
            const web = running && port && protocol === 'tcp' && !NOT_WEB.has(inner);
            const host = any ? 'localhost' : from.slice(0, from.lastIndexOf(':'));
            result.push({text, url: web ? `${HTTPS.has(inner) ? 'https' : 'http'}://${host}:${port}` : null});
        }
    }
    return result;
}

export function networks(info) {
    const entries = Object.entries(info.NetworkSettings?.Networks ?? {});
    return entries.map(([name, n]) => {
        const ip = n.IPAddress || n.GlobalIPv6Address || null;
        return {text: ip ? `${name}, ${ip}` : name, ip};
    });
}

export function mounts(info) {
    return (info.Mounts ?? []).map(m =>
        `${m.Type === 'volume' ? m.Name : m.Source || m.Type} → ${m.Destination}${m.RW === false ? ' (read-only)' : ''}`);
}

export function restartPolicy(info) {
    const {Name: name, MaximumRetryCount: max} = info.HostConfig?.RestartPolicy ?? {};
    return name === 'on-failure' && max ? `on-failure, up to ${max} times` : name || 'no';
}

export const commandArgv = info => [info.Path, ...info.Args ?? []].filter(Boolean);
