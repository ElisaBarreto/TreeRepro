import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { useTestDb } from '../../test/helpers/db.ts';
import { traitCategories, traitLevels, traits } from '../db/schema/dictionary.ts';
import { dictionaryPath, seedDictionary } from './seed.ts';

describe('RFC-62 R2 seedDictionary', () => {
  const t = useTestDb();

  it('loads the versioned dictionary: categories in first-appearance order, traits, levels in list order', async () => {
    // global-setup already seeded; a second run inserts nothing
    const report = await seedDictionary(t.db, dictionaryPath());
    expect(report).toEqual({ categories: 0, traits: 0, levels: 0 });

    const categories = await t.db
      .select()
      .from(traitCategories)
      .orderBy(asc(traitCategories.sortOrder));
    expect(categories.map((c) => c.key).slice(0, 4)).toEqual([
      'dispersal',
      'pollination',
      'reproduction',
      'fruit',
    ]);
    expect(categories.find((c) => c.key === 'fruit_color')?.label).toBe('Fruit Color');

    const [flowerColor] = await t.db.select().from(traits).where(eq(traits.key, 'flower_color'));
    expect(flowerColor).toMatchObject({
      categoryKey: 'flower_color',
      valueType: 'categorical',
      unit: null,
      active: true,
    });
    const [petalLength] = await t.db.select().from(traits).where(eq(traits.key, 'petal_length'));
    expect(petalLength).toMatchObject({
      categoryKey: 'flower',
      valueType: 'quantitative',
      unit: 'mm',
    });

    const levels = await t.db
      .select({ key: traitLevels.key, sortOrder: traitLevels.sortOrder })
      .from(traitLevels)
      .where(eq(traitLevels.traitId, flowerColor?.id as string))
      .orderBy(asc(traitLevels.sortOrder));
    expect(levels[0]).toEqual({ key: 'black_dark_purple', sortOrder: 1 });
    expect(levels.map((l) => l.key)).toContain('corolla_absent');
    const [quantitative] = await t.db.select().from(traits).where(eq(traits.key, 'seed_mass'));
    const none = await t.db
      .select()
      .from(traitLevels)
      .where(eq(traitLevels.traitId, quantitative?.id as string));
    expect(none).toEqual([]);
  });

  it('inserts only what is missing and never changes existing rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dict-'));
    const file = join(dir, 'extra.csv');
    // The extra rows are appended after the real dictionary's full content
    // (not a two-row file of their own) so `zz_test_category`'s first
    // appearance (its `sort_order`, RFC-62 R2) lands after every real row —
    // a standalone extra file would give it row_no 2, sorting it second in
    // /api/traits ahead of nearly every real category for the rest of the
    // test run. The real file is CRLF-terminated; COPY's CSV reader commits
    // to whatever line ending the first line uses, so appending plain-LF
    // rows after it as-is makes it see an "unquoted newline" and fail (per
    // the postgres.js COPY-hang gotcha, only after the idle guard fires) —
    // normalise to LF throughout before appending.
    const realDictionary = (await readFile(dictionaryPath(), 'utf8'))
      .replace(/\r\n/g, '\n')
      .replace(/\n$/, '');
    await writeFile(
      file,
      [
        realDictionary,
        'flower_color,flower_color,categorical,,CHANGED DESCRIPTION,black_dark_purple;blue;test_level_zz',
        'zz_test_trait,zz_test_category,quantitative,kg,A test trait,',
      ].join('\n'),
    );
    const report = await seedDictionary(t.db, file);
    expect(report).toEqual({ categories: 1, traits: 1, levels: 1 });
    const [flowerColor] = await t.db.select().from(traits).where(eq(traits.key, 'flower_color'));
    expect(flowerColor?.description).not.toBe('CHANGED DESCRIPTION');
    const again = await seedDictionary(t.db, file);
    expect(again).toEqual({ categories: 0, traits: 0, levels: 0 });
  });

  it('RFC-62 R2 skips a row whose broad_category is taxonomy, reference or record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'seed-'));
    const key = `zz_seed_trait_${Math.random().toString(16).slice(2)}`;
    const category = `zz_seed_category_${Math.random().toString(16).slice(2)}`;
    const file = join(dir, 'dict.csv');
    await writeFile(
      file,
      [
        'standard_trait,broad_category,value_type,standard_unit,description,harmonised_levels',
        'statistic,record,text,,What the value is.,',
        'wcvp_family,taxonomy,text,,The plant family.,',
        'primary_reference,reference,text,,The primary citation.,',
        `${key},${category},categorical,,A real trait,a;b`,
        '',
      ].join('\n'),
    );
    const report = await seedDictionary(t.db, file);
    expect(report).toEqual({ categories: 1, traits: 1, levels: 2 });
    const categories = await t.db
      .select({ key: traitCategories.key })
      .from(traitCategories)
      .where(inArray(traitCategories.key, ['taxonomy', 'reference', 'record']));
    expect(categories).toEqual([]);
    expect(await t.db.select().from(traits).where(eq(traits.key, 'statistic'))).toEqual([]);
    expect(await t.db.select().from(traits).where(eq(traits.key, 'wcvp_family'))).toEqual([]);
    expect(await t.db.select().from(traits).where(eq(traits.key, 'primary_reference'))).toEqual([]);
    const [row] = await t.db.select().from(traits).where(eq(traits.key, key));
    expect(row).toMatchObject({ categoryKey: category });
  });

  it('RFC-62 R2 refuses the pre-v1 header, inserting nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'seed-'));
    const key = `seed_v0_${Math.random().toString(16).slice(2)}`;
    const file = join(dir, 'dict.csv');
    await writeFile(
      file,
      `final_standard_trait,broad_category,trait_value_type,standard_unit,description,harmonised_levels\n${key},dispersal,categorical,,desc,a;b\n`,
    );
    await expect(seedDictionary(t.db, file)).rejects.toThrow('Unexpected header');
    expect(await t.db.select().from(traits).where(eq(traits.key, key))).toEqual([]);
  });

  it('RFC-62 R2 stores active=false from an optional seventh column; six-column files still load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'seed-'));
    const key = `seed_off_${Math.random().toString(16).slice(2)}`;
    const file = join(dir, 'dict.csv');
    await writeFile(
      file,
      `standard_trait,broad_category,value_type,standard_unit,description,harmonised_levels,active\n${key},dispersal,categorical,,desc,a;b,false\n`,
    );
    await seedDictionary(t.db, file);
    const [row] = await t.db
      .select({ active: traits.active })
      .from(traits)
      .where(eq(traits.key, key));
    expect(row?.active).toBe(false);
  });

  it('RFC-62 R2 refuses a seven-column file whose first six columns are not the dictionary header, inserting nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'seed-'));
    const key = `seed_wrong_header_${Math.random().toString(16).slice(2)}`;
    const file = join(dir, 'dict.csv');
    await writeFile(
      file,
      `foo,broad_category,value_type,standard_unit,description,harmonised_levels,active\n${key},dispersal,categorical,,desc,a;b,true\n`,
    );
    await expect(seedDictionary(t.db, file)).rejects.toThrow('Unexpected header');
    expect(await t.db.select().from(traits).where(eq(traits.key, key))).toEqual([]);
  });

  it('RFC-62 R2 refuses a seven-column file whose active value is neither true nor false, inserting nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'seed-'));
    const key = `seed_bad_${Math.random().toString(16).slice(2)}`;
    const file = join(dir, 'dict.csv');
    await writeFile(
      file,
      `standard_trait,broad_category,value_type,standard_unit,description,harmonised_levels,active\n${key},dispersal,categorical,,desc,a;b,maybe\n`,
    );
    await expect(seedDictionary(t.db, file)).rejects.toThrow('Invalid active value on line 2');
    expect(await t.db.select().from(traits).where(eq(traits.key, key))).toEqual([]);
  });

  it('RFC-64 R9 a malformed row fails within the idle timeout instead of hanging', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dict-'));
    const file = join(dir, 'broken.csv');
    // Seven fields where COPY expects six: the row behind the driver hang the
    // importer guards against (docs/gotchas/import.md); the seed must not hang either.
    await writeFile(
      file,
      'standard_trait,broad_category,value_type,standard_unit,description,harmonised_levels\nzz_broken,zz_cat,categorical,,desc,a;b,EXTRA\n',
    );
    const started = Date.now();
    await expect(seedDictionary(t.db, file, { copyIdleTimeoutMs: 2000 })).rejects.toThrow(
      /COPY made no progress|extra data after last expected column/i,
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await t.db.select().from(traits).where(eq(traits.key, 'zz_broken'))).toEqual([]);
  });
});
