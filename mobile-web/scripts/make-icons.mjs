// Regenerates the PWA icons from the repo's own app icon. Uses sharp from the
// repository root install (run `npm install` at the root first).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const sharp = createRequire(path.join(root, 'package.json'))('sharp');
const src = path.join(root, 'assets', 'icon-512.png');
const out = path.join(here, '..', 'public', 'icons');
const bg = { r: 11, g: 13, b: 18, alpha: 1 };

async function make(name, size, pad) {
  const inner = Math.round(size * (1 - pad * 2));
  const icon = await sharp(src).resize(inner, inner, { fit: 'contain', background: bg }).toBuffer();
  await sharp({ create: { width: size, height: size, channels: 4, background: bg } })
    .composite([{ input: icon, gravity: 'centre' }])
    .flatten({ background: bg })
    .png()
    .toFile(path.join(out, name));
}

await make('icon-192.png', 192, 0);
await make('icon-512.png', 512, 0);
await make('icon-maskable-512.png', 512, 0.12);
await make('apple-touch-icon.png', 180, 0.06);
console.log('icons written to', out);
