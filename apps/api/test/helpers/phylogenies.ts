import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A phylogenies directory holding `files` (paths relative to it), each written with `mtime` ms. */
export function figuresDir(files: string[], mtime = 1_700_000_000_000): string {
  const dir = mkdtempSync(join(tmpdir(), 'phylo-'));
  for (const file of files) {
    const path = join(dir, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, file);
    utimesSync(path, mtime / 1000, mtime / 1000);
  }
  return dir;
}

/** The PNG and display copy of the figure named `name` on `platform`. */
export const figure = (name: string, platform = 'treerepro') => [
  `${platform}/${name}.png`,
  `${platform}/display/${name}.jpg`,
];

/** A trait's figure name (RFC-79 R1). */
export const shares = (traitKey: string) => `shares_${traitKey}_family`;

/** A category's coverage figure name (RFC-79 R1). */
export const coverage = (categoryKey: string) => `coverage_${categoryKey}_family`;
