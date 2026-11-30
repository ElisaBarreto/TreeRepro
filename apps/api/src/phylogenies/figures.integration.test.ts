import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTestApp } from '../../test/helpers/app.ts';
import { createTrait, createTraitCategory } from '../../test/helpers/dataset.ts';
import { coverage, figure, figuresDir, shares } from '../../test/helpers/phylogenies.ts';
import type { Visibility } from '../access/visibility.ts';
import { figurePath, listFigures } from './figures.ts';

const VIEWER: Visibility = { inactive: false, plotIds: null, platform: 'treerepro' };
const V = '1700000000000';

describe('RFC-79 R1, R2, R4 listFigures', () => {
  const t = useTestApp();

  it('lists category coverage first, in category order, then visible traits by key, each with its mtime', async () => {
    const late = await createTraitCategory(t.db, { sortOrder: 9001 });
    const early = await createTraitCategory(t.db, { sortOrder: 9000 });
    const b = await createTrait(t.db, { key: `phy_b_${Date.now()}` });
    const a = await createTrait(t.db, { key: `phy_a_${Date.now()}` });
    const dir = figuresDir([
      ...figure(shares(b.key)),
      ...figure(coverage(late.key)),
      ...figure(shares(a.key)),
      ...figure(coverage(early.key)),
    ]);
    expect(await listFigures(t.db, VIEWER, dir)).toEqual([
      { key: coverage(early.key), traitId: null, categoryKey: early.key, version: V },
      { key: coverage(late.key), traitId: null, categoryKey: late.key, version: V },
      { key: shares(a.key), traitId: a.id, categoryKey: null, version: V },
      { key: shares(b.key), traitId: b.id, categoryKey: null, version: V },
    ]);
  });

  it('lists a trait whose key carries capitals', async () => {
    const a = await createTrait(t.db, { key: `phy_RGB_${Date.now()}` });
    const dir = figuresDir(figure(shares(a.key)));
    expect(await listFigures(t.db, VIEWER, dir)).toEqual([
      { key: shares(a.key), traitId: a.id, categoryKey: null, version: V },
    ]);
  });

  it('omits a PNG without its display copy', async () => {
    const a = await createTrait(t.db, { key: `phy_nodisplay_${Date.now()}` });
    const dir = figuresDir([`treerepro/${shares(a.key)}.png`]);
    expect(await listFigures(t.db, VIEWER, dir)).toEqual([]);
  });

  it('omits unknown keys, other names and the genus-level figures', async () => {
    const a = await createTrait(t.db, { key: `phy_genus_${Date.now()}` });
    const dir = figuresDir([
      ...figure(shares('no_such_trait_xyz')),
      ...figure(coverage('no_such_category_xyz')),
      ...figure(`shares_${a.key}_genus`),
      ...figure(`trait_${a.key}`),
    ]);
    expect(await listFigures(t.db, VIEWER, dir)).toEqual([]);
  });

  it('omits an inactive trait figure unless the viewer holds dataset.read_inactive', async () => {
    const off = await createTrait(t.db, { key: `phy_off_${Date.now()}`, active: false });
    const dir = figuresDir(figure(shares(off.key)));
    expect(await listFigures(t.db, VIEWER, dir)).toEqual([]);
    expect(await listFigures(t.db, { ...VIEWER, inactive: true }, dir)).toEqual([
      { key: shares(off.key), traitId: off.id, categoryKey: null, version: V },
    ]);
  });

  it('ignores the plot restriction', async () => {
    const a = await createTrait(t.db, { key: `phy_plot_${Date.now()}` });
    const dir = figuresDir(figure(shares(a.key)));
    expect(await listFigures(t.db, { ...VIEWER, plotIds: [] }, dir)).toHaveLength(1);
  });

  it('reads only the request platform directory: plantrepro with only treerepro/ is []', async () => {
    const a = await createTrait(t.db, { key: `phy_tr_${Date.now()}` });
    const dir = figuresDir(figure(shares(a.key)));
    expect(await listFigures(t.db, { ...VIEWER, platform: 'plantrepro' }, dir)).toEqual([]);
  });

  it('a missing directory is []', async () => {
    expect(await listFigures(t.db, VIEWER, join(tmpdir(), 'phylo-missing-dir'))).toEqual([]);
  });

  it('figurePath names the PNG or the display copy inside the platform directory', () => {
    expect(figurePath('/d', 'plantrepro', 'shares_seed_mass_family', 'full')).toBe(
      '/d/plantrepro/shares_seed_mass_family.png',
    );
    expect(figurePath('/d', 'treerepro', 'coverage_seed_family', 'display')).toBe(
      '/d/treerepro/display/coverage_seed_family.jpg',
    );
  });
});
