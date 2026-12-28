import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
const reply = Gio.DBus.session.call_sync('test.Driver', '/test/Driver', 'test.Driver', 'Eval',
    new GLib.Variant('(s)', [ARGV[0]]), null, 0, 120000, null).deepUnpack()[0];
print(reply.startsWith('ERROR') ? reply.split('\n')[0].slice(0, 160) : reply);
System.exit(reply.startsWith('ERROR') ? 1 : 0);
