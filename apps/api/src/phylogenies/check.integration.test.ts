import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTestApp } from '../../test/helpers/app.ts';
import { createTrait, createTraitCategory } from '../../test/helpers/dataset.ts';
import { coverage, figure, figuresDir, shares } from '../../test/helpers/phylogenies.ts';
import { checkFigures } from './check.ts';

describe('RFC-79 R5 checkFigures', () => {
  const t = useTestApp();

  it('ok for matching names with display copies, listing active traits without a figure', async () => {
    const a = await createTrait(t.db, { key: `chk_a_${Date.now()}` });
    const b = await createTrait(t.db, { key: `chk_b_${Date.now()}` });
    const cat = await createTraitCategory(t.db);
    const dir = join(
      figuresDir([...figure(coverage(cat.key)), ...figure(shares(a.key))]),
      'treerepro',
    );
    const report = await checkFigures(t.db, dir);
    expect(report).toMatchObject({ ok: true, unknown: [], missingDisplay: [] });
    expect(report.withoutFigure).toContain(b.key);
    expect(report.withoutFigure).not.toContain(a.key);
  });

  it('accepts a trait whose key carries capitals', async () => {
    const a = await createTrait(t.db, { key: `chk_RGB_${Date.now()}` });
    const dir = join(figuresDir(figure(shares(a.key))), 'treerepro');
    expect(await checkFigures(t.db, dir)).toMatchObject({ ok: true, unknown: [] });
  });

  it('refuses an unknown name', async () => {
    const dir = join(
      figuresDir([...figure(shares('not_a_trait_zz')), ...figure(coverage('not_a_category_zz'))]),
      'treerepro',
    );
    expect(await checkFigures(t.db, dir)).toMatchObject({
      ok: false,
      unknown: [coverage('not_a_category_zz'), shares('not_a_trait_zz')],
    });
  });

  it('refuses a name of neither form, valid or not', async () => {
    const dir = join(
      figuresDir([
        'treerepro/shares_seed-mass_family.png',
        'treerepro/trait_seed_mass.png',
        'treerepro/shares_seed_mass_genus.png',
      ]),
      'treerepro',
    );
    expect(await checkFigures(t.db, dir)).toMatchObject({
      ok: false,
      unknown: ['shares_seed-mass_family', 'shares_seed_mass_genus', 'trait_seed_mass'],
    });
  });

  it('refuses a PNG without display copy', async () => {
    const a = await createTrait(t.db, { key: `chk_nod_${Date.now()}` });
    const dir = join(figuresDir([`treerepro/${shares(a.key)}.png`]), 'treerepro');
    expect(await checkFigures(t.db, dir)).toMatchObject({
      ok: false,
      missingDisplay: [shares(a.key)],
    });
  });

  it('refuses a missing directory', async () => {
    expect(await checkFigures(t.db, '/no/such/phylogenies/dir')).toMatchObject({
      ok: false,
      missingDir: true,
    });
  });
});
