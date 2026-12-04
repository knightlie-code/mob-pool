// What the one-line installers (install/) download from the pool: the CPU worker as a .tar.gz,
// built from this checkout, so a contributor always runs the client this pool serves. Plain
// ustar written by hand, since the coordinator uses Node built-ins only; tar on macOS, Linux
// and Windows 10+ unpacks it.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

// package.json, the shared engine (src/) and the CLI: everything worker/cli.js imports
export function clientFiles(root) {
  const files = ['package.json', 'worker/cli.js'];
  for (const f of fs.readdirSync(path.join(root, 'src')).sort()) if (f.endsWith('.js')) files.push('src/' + f);
  return files.map((name) => ({ name, data: fs.readFileSync(path.join(root, name)) }));
}

export function tarGz(files, mtime = Math.floor(Date.now() / 1000)) {
  const blocks = [];
  for (const { name, data } of files) {
    if (Buffer.byteLength(name) > 99) throw new Error(`name too long for ustar: ${name}`);
    const h = Buffer.alloc(512);
    const put = (s, at, len) => h.write(s, at, len, 'ascii');
    const oct = (n, at, len) => put(n.toString(8).padStart(len - 1, '0') + '\0', at, len);
    put(name, 0, 100);
    oct(0o644, 100, 8); oct(0, 108, 8); oct(0, 116, 8);   // mode, uid, gid
    oct(data.length, 124, 12); oct(mtime, 136, 12);
    h.fill(0x20, 148, 156);                                // checksum counts itself as spaces
    put('0', 156, 1);                                      // a regular file
    put('ustar\0' + '00', 257, 8);
    let sum = 0;
    for (const b of h) sum += b;
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));                         // two empty blocks end the archive
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 });
}
