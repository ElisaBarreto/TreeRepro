import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PhylogenyFigure, Platform } from '@treerepro/contracts';
import { and, asc, inArray } from 'drizzle-orm';
import { traitVisible, type Visibility } from '../access/visibility.ts';
import type { DbExecutor } from '../db/client.ts';
import { traitCategories, traits } from '../db/schema/dictionary.ts';

/** A trait's figure: `shares_<trait key>_family`. @rfc RFC-79 R1 */
export const TRAIT_FIGURE = /^shares_([A-Za-z0-9_]+)_family$/;
/** A category's coverage figure: `coverage_<category key>_family`. @rfc RFC-79 R1 */
export const CATEGORY_FIGURE = /^coverage_([A-Za-z0-9_]+)_family$/;

/**
 * `apps/api/phylogenies/`, next to `src/` in development and to `dist/` in
 * the image; production mounts `/srv/phylogenies` instead.
 * @rfc RFC-79 R1
 */
export function defaultPhylogeniesDir(): string {
  return fileURLToPath(new URL('../../phylogenies', import.meta.url));
}

/** The PNG (`full`) or display copy of the figure named `key`. @rfc RFC-79 R1 */
export function figurePath(
  dir: string,
  platform: Platform,
  key: string,
  size: 'display' | 'full',
): string {
  return size === 'full'
    ? join(dir, platform, `${key}.png`)
    : join(dir, platform, 'display', `${key}.jpg`);
}

/** The names, without extension, of the `.<ext>` files in `dir`; none when it is missing. @rfc RFC-79 R1 */
export async function namesIn(dir: string, ext: string): Promise<string[] | null> {
  const files = await readdir(dir).catch(() => null);
  return (
    files?.flatMap((n) => (n.endsWith(`.${ext}`) ? [n.slice(0, -(ext.length + 1))] : [])) ?? null
  );
}

const keysOf = (names: string[], form: RegExp) =>
  names.flatMap((n) => {
    const key = form.exec(n)?.[1];
    return key ? [key] : [];
  });

/**
 * The figures of the viewer's platform: existing categories' coverage first,
 * in dictionary order, then every trait the viewer may see (inactive ones only
 * with `dataset.read_inactive`; no plot filter), by key, each only with its
 * display copy present.
 * @rfc RFC-79 R1, R2, R4
 */
export async function listFigures(
  db: DbExecutor,
  visibility: Visibility,
  dir: string,
): Promise<PhylogenyFigure[]> {
  const base = join(dir, visibility.platform);
  const display = new Set(await namesIn(join(base, 'display'), 'jpg'));
  const names = ((await namesIn(base, 'png')) ?? []).filter((n) => display.has(n));
  const categoryKeys = keysOf(names, CATEGORY_FIGURE);
  const traitKeys = keysOf(names, TRAIT_FIGURE);
  const [categories, traitRows] = await Promise.all([
    categoryKeys.length === 0
      ? []
      : db
          .select({ key: traitCategories.key })
          .from(traitCategories)
          .where(inArray(traitCategories.key, categoryKeys))
          .orderBy(asc(traitCategories.sortOrder), asc(traitCategories.key)),
    traitKeys.length === 0
      ? []
      : db
          .select({ id: traits.id, key: traits.key })
          .from(traits)
          .where(and(inArray(traits.key, traitKeys), traitVisible(visibility))),
  ]);
  const found = [
    ...categories.map((c) => ({
      key: `coverage_${c.key}_family`,
      traitId: null,
      categoryKey: c.key,
    })),
    ...traitRows
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((r) => ({ key: `shares_${r.key}_family`, traitId: r.id, categoryKey: null })),
  ];
  return Promise.all(
    found.map(async (f) => ({
      ...f,
      version: String(
        Math.trunc((await stat(figurePath(dir, visibility.platform, f.key, 'full'))).mtimeMs),
      ),
    })),
  );
}
