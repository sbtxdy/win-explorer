import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64'
);

export function makeTempDir(prefix = 'win-explorer-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function useTempDir(t, prefix = 'win-explorer-test-') {
  const dir = makeTempDir(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
