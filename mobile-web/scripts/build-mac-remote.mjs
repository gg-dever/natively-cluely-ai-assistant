// Builds mac-remote/NativelyRemote.swift into build/Natively Remote.app.
// macOS only (the helper uses AppKit); needs Xcode's swiftc.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  console.error('Natively Remote is a macOS helper; there is no Windows build of it.');
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = join(root, 'mac-remote', 'build', 'Natively Remote.app');
const macos = join(app, 'Contents', 'MacOS');
rmSync(app, { recursive: true, force: true });
mkdirSync(macos, { recursive: true });

writeFileSync(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.natively.mobile-remote</string>
  <key>CFBundleName</key><string>Natively Remote</string>
  <key>CFBundleExecutable</key><string>NativelyRemote</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);

execFileSync('swiftc', ['-O', join(root, 'mac-remote', 'NativelyRemote.swift'), '-o', join(macos, 'NativelyRemote')], { stdio: 'inherit' });
execFileSync('codesign', ['--force', '--sign', '-', app], { stdio: 'inherit' });
console.log(`Built ${app}`);
