const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const root = path.join(__dirname, '..');
const FILES = [
  'background.js', 'mcp-bridge.js', 'injected.js', 'content.js',
  'css-format.js', 'net-format.js', 'decoders.js', 'provenance.js',
  'lz-string.js', 'stream-format.js', 'store.js',
  'sidepanel.html', 'sidepanel.js', 'sidepanel.css', 'theme.js',
  'sandbox.html', 'sandbox.js',
  'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png',
];

const source = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

const chrome = structuredClone(source);
delete chrome.sidebar_action;
delete chrome.browser_specific_settings;
chrome.background = { service_worker: chrome.background.service_worker };

const firefox = structuredClone(source);
delete firefox.side_panel;
firefox.permissions = firefox.permissions.filter((p) => p !== 'sidePanel');
firefox.background = { scripts: firefox.background.scripts };

function pack(target, manifest) {
  const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') }];
  for (const f of FILES) entries.push({ name: f, data: fs.readFileSync(path.join(root, f)) });

  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(deflated.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, deflated);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + deflated.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);

  const out = path.join(root, 'dist', `netlens-${target}-${manifest.version}.zip`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.concat([...locals, centralBuf, end]));
  console.log(`${path.relative(root, out)}: ${entries.length} files`);
}

pack('chrome', chrome);
pack('firefox', firefox);
