import { join } from 'node:path';
import type { DbExecutor } from '../db/client.ts';
import { traitCategories, traits } from '../db/schema/dictionary.ts';
import { CATEGORY_FIGURE, namesIn, TRAIT_FIGURE } from './figures.ts';

/** @rfc RFC-79 R5 */
export interface FiguresReport {
  ok: boolean;
  missingDir: boolean;
  unknown: string[];
  missingDisplay: string[];
  withoutFigure: string[];
}

/**
 * Checks one platform's figures directory against the trait dictionary before
 * it is published: names of neither form or with an unknown key, and PNGs
 * without a display copy, fail it; active traits without a figure are only
 * reported.
 * @rfc RFC-79 R5
 */
export async function checkFigures(db: DbExecutor, dir: string): Promise<FiguresReport> {
  const pngs = await namesIn(dir, 'png');
  const display = new Set(await namesIn(join(dir, 'display'), 'jpg'));
  const [rows, categories] = await Promise.all([
    db.select({ key: traits.key, active: traits.active }).from(traits),
    db.select({ key: traitCategories.key }).from(traitCategories),
  ]);
  const knownTraits = new Set(rows.map((r) => r.key));
  const knownCategories = new Set(categories.map((c) => c.key));
  const traitOf = (n: string) => TRAIT_FIGURE.exec(n)?.[1];
  const known = (n: string) => {
    const trait = traitOf(n);
    const category = CATEGORY_FIGURE.exec(n)?.[1];
    return (
      (trait !== undefined && knownTraits.has(trait)) ||
      (category !== undefined && knownCategories.has(category))
    );
  };
  const figured = new Set((pngs ?? []).map(traitOf));
  const report = {
    missingDir: pngs === null,
    unknown: (pngs ?? []).filter((n) => !known(n)).sort(),
    missingDisplay: (pngs ?? []).filter((n) => !display.has(n)).sort(),
    withoutFigure: rows
      .filter((r) => r.active && !figured.has(r.key))
      .map((r) => r.key)
      .sort(),
  };
  const ok =
    !report.missingDir && report.unknown.length === 0 && report.missingDisplay.length === 0;
  return { ok, ...report };
}
