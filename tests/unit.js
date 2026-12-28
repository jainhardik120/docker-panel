// Run: gjs -m tests/unit.js
import System from 'system';
import * as F from '../extension/lib/format.js';
import * as M from '../extension/lib/model.js';
import {runCommand} from '../extension/lib/runCommand.js';
import * as T from '../extension/lib/terminal.js';

let failed = 0, passed = 0;
function eq(actual, expected, what) {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a === b) {
        passed++;
    } else {
        failed++;
        print(`FAIL ${what}\n  got      ${a}\n  expected ${b}`);
    }
}

eq([0, 999, 48e6, 9.4e6, 1e6, 999.9e6, 1.4e9, -1].map(F.bytes), ['0 B', '999 B', '48 MB', '9.4 MB', '1 MB', '1.0 GB', '1.4 GB', '–'], 'bytes');
eq([0, 1, 59, 60, 150, 3500, 5400, 172800, 1.3e6, 1e7, 1e8].map(F.duration), ['less than a second', '1 second', '59 seconds', 'about a minute', '2 minutes', '58 minutes', '2 hours', '2 days', '2 weeks', '3 months', '3 years'], 'duration');
eq(F.upStatus('Up 4 seconds (healthy)', '1970-01-02T00:00:00Z', 86400 + 180), 'Up 3 minutes (healthy)', 'uptime keeps counting');
eq(F.upStatus('Up 4 seconds', '0001-01-01T00:00:00Z', 5), 'Up 4 seconds', 'no start time');
eq(F.nameList(['a', 'b', 'c', 'd']), 'a, b and 2 more', 'nameList');
eq(F.shellQuote("it's"), "'it'\\''s'", 'quote');
eq(F.dayTime('0001-01-01T00:00:00Z'), null, 'never');

const c = (name, state = 'exited', project, status = 'Exited (0) 3 days ago') => M.container({
    Id: name.padEnd(64, '0'), Names: [`/${name}`], State: state, Status: status, Image: 'x', ImageID: 'sha256:1',
    Labels: project ? {'com.docker.compose.project': project} : {},
    Mounts: [{Type: 'volume', Name: 'vol'}, {Type: 'bind', Source: '/x'}]});
const names = list => list.map(e => e.container?.name ?? `[${e.project}:${e.children.map(x => x.name)}]`);
const all = [c('zed'), c('web-2', 'exited', 'web'), c('beta', 'running'), c('web-10', 'running', 'web'), c('old-1', 'exited', 'old'), c('alpha')];
eq(names(M.arrange(all)), ['beta', '[web:web-10,web-2]', 'alpha', 'zed', '[old:old-1]'], 'running first, then groups');
eq(names(M.arrange(all, 'web')), ['web-10', 'web-2'], 'search flattens projects');
eq(c('a', 'running', null, 'Up About an hour').status, 'Up about an hour', 'status wording');
eq(M.groupNote(all.filter(x => x.project === 'web')), '2 containers, 1 running', 'groupNote');
eq(M.exitNote(c('a', 'exited', null, 'Exited (137) 2 weeks ago')), 'Exited (137)', 'exitNote');
eq(M.exitNote(c('a', 'created', null, 'Created')), 'Created', 'created');
eq([M.childLabel('web', 'web-2'), M.childLabel('web', 'other')], ['2', 'other'], 'childLabel');
eq(M.volume({Name: 'vol'}, all).usedBy.length, 6, 'volume use');
eq(M.image({Id: 'sha256:1234567890abcdef', RepoTags: null}, []).name, '<untagged> 1234567890ab', 'untagged');

const stat = (used, system, extra) => ({cpu_stats: {cpu_usage: {total_usage: used}, system_cpu_usage: system, online_cpus: 4}, memory_stats: {usage: 100, stats: {inactive_file: 30}}, ...extra});
eq(M.usage(stat(150, 1100), stat(100, 1000)), {cpu: 200, memory: 70, rx: null, tx: null}, 'usage');
eq(M.usage(stat(50, 1100), stat(100, 1000)).cpu, null, 'counter reset');

const port = (key, HostIp, HostPort) => ({[key]: [{HostIp, HostPort}, ...HostIp === '0.0.0.0' ? [{HostIp: '::', HostPort}] : []]});
const info = p => ({State: {Running: true}, NetworkSettings: {Ports: p}});
eq(M.ports(info({...port('9443/tcp', '0.0.0.0', '9443'), '9000/tcp': null})), [{text: '9443 → 9443/tcp', url: 'https://localhost:9443'}], 'ipv4+ipv6 merged');
eq(M.ports(info(port('80/tcp', '127.0.0.1', '8080'))), [{text: '127.0.0.1:8080 → 80/tcp', url: 'http://127.0.0.1:8080'}], 'bound address');
eq(M.ports(info({...port('5432/tcp', '', '5432'), ...port('53/udp', '', '53')})).map(p => p.url), [null, null], 'not web');
eq(M.ports({State: {}, HostConfig: {PortBindings: port('80/tcp', '', '8080')}}), [{text: '8080 → 80/tcp', url: null}], 'stopped');

eq(runCommand({
    Id: 'abc123', Name: '/web', Path: 'x', HostConfig: {
        RestartPolicy: {Name: 'on-failure', MaximumRetryCount: 3}, NetworkMode: 'mynet', Binds: ['data:/data', '/a b:/c:ro'],
        PortBindings: {'80/tcp': [{HostIp: '127.0.0.1', HostPort: '8080'}], '53/udp': [{HostIp: '', HostPort: '53'}]}, Memory: 1048576},
    Config: {Hostname: 'abc123', Image: 'nginx:1', Env: ['PATH=/bin', "MSG=it's"], Cmd: ['a', 'b c'], Entrypoint: ['/e', '-x'],
        Labels: {'com.docker.compose.project': 'p', mine: '1', theirs: '2'}},
}, {Config: {Env: ['PATH=/bin'], Cmd: ['z'], Entrypoint: null, Labels: {theirs: '2'}}}),
"docker run -d --name web --restart on-failure:3 --network mynet -p 127.0.0.1:8080:80 -p 53:53/udp -v data:/data -v '/a b:/c:ro' -e 'MSG=it'\\''s' -l mine=1 --memory 1048576 --entrypoint /e nginx:1 -x a 'b c'", 'runCommand');

const argv = ['docker', 'exec', '-it', 'a b', 'sh'];
const custom = async t => (await T.plan('custom', t, argv)).argv;
eq(await custom('term -e {command}'), ['term', '-e', ...argv], '{command} as a word');
eq(await custom('term -e'), ['term', '-e', ...argv], 'no placeholder');
eq(await custom('term -c "{command}; read"'), ['term', '-c', "docker exec -it 'a b' sh; read"], '{command} inside quotes');
eq(await custom('term "oops').catch(e => e.message), 'The custom terminal command has unbalanced quotes', 'bad quotes');
eq(await custom(' ').catch(e => e.message.startsWith('Enter')), true, 'empty custom command');
eq(T.tabConfig('a "b"', ['echo', '\\']).includes(`title = "a \\"b\\""`), true, 'toml escape');
eq(await T.plan('system', '', argv).then(p => !!(p.warp || p.argv)), true, 'system default resolves');

print(`${passed} passed, ${failed} failed`);
System.exit(failed ? 1 : 0);
