import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  MapEntry,
  MeResponse,
  PhylogenyFigure,
  TraitDetail,
  TraitSpeciesItem,
} from '@treerepro/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client.ts';
import { MAP_FRAME } from '../../components/maps/MapFigure.tsx';
import { humaniseKey } from '../../lib/format.ts';
import {
  FAMILIES,
  FAMILY,
  RECORD,
  SEED_LENGTH_DETAIL,
  SEED_MASS_DETAIL,
  SEXUAL_SYSTEM_DETAIL,
  TRAIT_SPECIES_MISSING,
  TRAIT_SPECIES_UNDECIDED,
  TRAIT_SPECIES_WITH_DATA,
} from '../../test/dataset-fixtures.ts';
import { ME } from '../../test/fixtures.ts';
import { MAP_VALUES } from '../../test/map-fixtures.ts';
import { renderAt } from '../../test/router.tsx';

const auth = vi.hoisted(() => ({
  login: vi.fn(),
  loginTotp: vi.fn(),
  fetchMe: vi.fn(),
  logout: vi.fn(),
  logoutAll: vi.fn(),
  changePassword: vi.fn(),
  totpSetup: vi.fn(),
  totpConfirm: vi.fn(),
  totpDisable: vi.fn(),
}));
const dataset = vi.hoisted(() => ({
  fetchTrait: vi.fn(),
  fetchTraitSpecies: vi.fn(),
  fetchFamilies: vi.fn(),
  fetchGenera: vi.fn(),
  fetchRecords: vi.fn(),
  fetchRecordGroups: vi.fn(),
  fetchRecord: vi.fn(),
}));
// `TraitPage`'s Maps section calls `useMaps()` itself (RFC-76 R8); mocked
// directly, the same way `MapsPage.test.tsx` does — `fetchMaps` is defined
// in the same module and a same-module reference `vi.mock` never reaches.
const maps = vi.hoisted(() => ({ useMaps: vi.fn(), useMapValues: vi.fn() }));
vi.mock('../../api/auth.ts', () => auth);
vi.mock('../../api/dataset.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/dataset.ts')>()),
  ...dataset,
}));
vi.mock('../../api/maps.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/maps.ts')>()),
  ...maps,
}));
// RFC-79 R7: the phylogeny beside the map, mocked the same way.
const phylo = vi.hoisted(() => ({ usePhylogenies: vi.fn() }));
vi.mock('../../api/phylogenies.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/phylogenies.ts')>()),
  ...phylo,
}));
const phyloResult = (data: PhylogenyFigure[]) => ({
  data,
  isPending: false,
  isSuccess: true,
});

function mapsResult(data: MapEntry[]) {
  return { data, isPending: false, isSuccess: true, isError: false, error: null };
}

const READER: MeResponse = { ...ME, permissions: ['dataset.read'] };
const page = (data: TraitSpeciesItem[], nextCursor: string | null = null) => ({
  data,
  meta: { nextCursor },
});

beforeEach(() => {
  auth.fetchMe.mockReset();
  dataset.fetchTrait.mockReset();
  dataset.fetchTraitSpecies.mockReset();
  dataset.fetchFamilies.mockReset();
  dataset.fetchGenera.mockReset();
  dataset.fetchRecords
    .mockReset()
    .mockResolvedValue({ data: [RECORD], meta: { nextCursor: null } });
  // A categorical trait's drawer reads groups (RFC-63 R18): RECORD alone is one.
  dataset.fetchRecordGroups.mockReset().mockResolvedValue({
    data: [
      {
        level: RECORD.level,
        secondaryReference: RECORD.secondaryReference,
        nRecords: 1,
        nReferences: 1,
        validationCount: 0,
        contestCount: 0,
        contested: false,
        record: RECORD,
      },
    ],
    meta: { nextCursor: null },
  });
  dataset.fetchRecord.mockReset().mockReturnValue(new Promise(() => {}));
  maps.useMaps.mockReset();
  phylo.usePhylogenies.mockReset().mockReturnValue(phyloResult([]));
  maps.useMapValues.mockReturnValue({ isPending: false, isError: false, data: MAP_VALUES });
  auth.fetchMe.mockResolvedValue(READER);
  dataset.fetchTrait.mockResolvedValue(SEXUAL_SYSTEM_DETAIL);
  dataset.fetchTraitSpecies.mockResolvedValue(page([TRAIT_SPECIES_WITH_DATA]));
  dataset.fetchFamilies.mockResolvedValue(FAMILIES);
  dataset.fetchGenera.mockResolvedValue({ data: [], meta: { nextCursor: null } });
  maps.useMaps.mockReturnValue(mapsResult([]));
});

// Opens the trait's own page and waits for the header to name it — the
// pending header reads "Trait", so a heading query without the name would
// return before the trait resolved.
async function openPage(trait: TraitDetail = SEXUAL_SYSTEM_DETAIL, search = '') {
  dataset.fetchTrait.mockResolvedValue(trait);
  const utils = renderAt(`/app/traits/${trait.id}${search}`);
  expect(
    await screen.findByRole('heading', {
      level: 1,
      name: new RegExp(`^${trait.key.replaceAll('_', ' ')}`),
    }),
  ).toBeInTheDocument();
  return utils;
}

function definition(label: string): HTMLElement {
  const dd = screen.getByText(label, { selector: 'dt' }).nextElementSibling;
  if (!(dd instanceof HTMLElement)) throw new Error(`no <dd> after ${label}`);
  return dd;
}

describe('RFC-62 R7 TraitPage header', () => {
  it('names the trait, its category, unit and counts, and links the category to the filtered list', async () => {
    await openPage(SEED_MASS_DETAIL);
    expect(dataset.fetchTrait).toHaveBeenCalledWith(SEED_MASS_DETAIL.id);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Quantitative');
    expect(screen.getByText('Dry mass of one seed.')).toBeInTheDocument();
    expect(within(definition('Category')).getByRole('link', { name: 'Seed' })).toHaveAttribute(
      'href',
      '/app/traits?categoryKey=seed',
    );
    expect(definition('Unit')).toHaveTextContent('mg');
    expect(definition('Species with data')).toHaveTextContent('3');
    expect(definition('Species missing data')).toHaveTextContent('9');
    expect(definition('Species validated')).toHaveTextContent('1');
  });

  it('reads "—" for a trait without a unit and flags an inactive one', async () => {
    await openPage({ ...SEXUAL_SYSTEM_DETAIL, active: false });
    expect(definition('Unit')).toHaveTextContent('—');
    expect(within(screen.getByRole('heading', { level: 1 })).getByText('inactive')).toBeVisible();
  });

  it('RFC-13 R4 TRAIT_NOT_FOUND and a rejected id both read as not found; a 403 as the permission sentence', async () => {
    dataset.fetchTrait.mockRejectedValue(new ApiError(404, 'TRAIT_NOT_FOUND', 'x'));
    const first = renderAt(`/app/traits/${SEXUAL_SYSTEM_DETAIL.id}`);
    expect(await screen.findByRole('alert')).toHaveTextContent('This trait does not exist.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(dataset.fetchTraitSpecies).not.toHaveBeenCalled();
    first.unmount();

    dataset.fetchTrait.mockRejectedValue(new ApiError(403, 'PERMISSION_DENIED', 'x'));
    renderAt(`/app/traits/${SEXUAL_SYSTEM_DETAIL.id}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You do not have permission to do this.',
    );
  });
});

describe('RFC-62 R7 TraitPage distribution', () => {
  it('shows one chip per level with its species and record counts', async () => {
    await openPage();
    const levels = screen.getByRole('list', { name: 'Level distribution' });
    expect(levels.className).toContain('flex-wrap');
    expect(
      within(levels)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['hermaphrodite 8 species · 19 records', 'dioecious 4 species · 5 records']);
  });

  it('inflects the record count and leaves "species" alone: one record reads "1 record"', async () => {
    await openPage({
      ...SEXUAL_SYSTEM_DETAIL,
      distribution: {
        levels: [
          {
            level: { id: '018f6a5e-7c3d-7a2b-9c1e-4f5a6b7c8e11', key: 'hermaphrodite' },
            speciesCount: 1,
            recordCount: 1,
          },
        ],
      },
    });
    const levels = screen.getByRole('list', { name: 'Level distribution' });
    expect(within(levels).getByRole('listitem').textContent).toBe(
      'hermaphrodite 1 species · 1 record',
    );
  });

  it('RFC-62 R7 shows the mean of each field with the unit, and says the means are per species (issue #234)', async () => {
    await openPage(SEED_MASS_DETAIL);
    const spread = screen.getByRole('list', { name: 'Numeric distribution' });
    expect(
      within(spread)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['mean of single values 1.25 mg', 'mean of min 0.5 mg', 'mean of max 3 mg']);
    expect(
      screen.getByText(
        'Each species is averaged first, so every species weighs the same. Across 3 species with harmonised records.',
      ),
    ).toBeInTheDocument();
    // RFC-62 R7 caches the summary (it may be older than its ten-minute window), so the page says when it
    // was counted — wherever there is something counted.
    expect(screen.getByText(/^Counted at 2026-09-18 08:00 UTC/)).toBeInTheDocument();
  });

  it('RFC-62 R7 shows only the fields that have a mean: a range-only trait reads min and max (issue #234)', async () => {
    await openPage({
      ...SEED_MASS_DETAIL,
      distribution: {
        numeric: [
          {
            unit: 'mg',
            means: { single: null, mean: null, median: null, min: 0.5, max: 3 },
            speciesCount: 2,
          },
        ],
      },
    });
    const spread = screen.getByRole('list', { name: 'Numeric distribution' });
    expect(
      within(spread)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['mean of min 0.5 mg', 'mean of max 3 mg']);
  });

  it('RFC-62 R7 shows each unit on its own, with its species count, never averaged together (issue #258)', async () => {
    const only = { single: null, mean: null, median: null, min: null, max: null };
    await openPage({
      ...SEED_MASS_DETAIL,
      distribution: {
        numeric: [
          { unit: 'rgb_0_255', means: { ...only, single: 100 }, speciesCount: 3 },
          { unit: 'proportion_0_1', means: { ...only, single: 0.4 }, speciesCount: 2 },
        ],
      },
    });
    const texts = (name: string) =>
      within(screen.getByRole('list', { name }))
        .getAllByRole('listitem')
        .map((item) => item.textContent);
    expect(texts('Numeric distribution in rgb_0_255')).toEqual([
      'mean of single values 100 rgb_0_255',
    ]);
    expect(texts('Numeric distribution in proportion_0_1')).toEqual([
      'mean of single values 0.4 proportion_0_1',
    ]);
    expect(screen.getByText('Across 3 species in rgb_0_255.')).toBeInTheDocument();
    expect(screen.getByText('Across 2 species in proportion_0_1.')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Each species is averaged first, so every species weighs the same. Values in different units are never averaged together.',
      ),
    ).toBeInTheDocument();
  });

  it('says so instead when no record has been harmonised yet, whatever the value type', async () => {
    const quantitative = await openPage(SEED_LENGTH_DETAIL);
    expect(screen.getByText('No harmonised records yet.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Numeric distribution' })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Counted at/)).not.toBeInTheDocument();
    quantitative.unmount();

    dataset.fetchTrait.mockResolvedValue({
      ...SEXUAL_SYSTEM_DETAIL,
      distribution: { levels: [] },
    });
    renderAt(`/app/traits/${SEXUAL_SYSTEM_DETAIL.id}`);
    expect(await screen.findByText('No harmonised records yet.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Level distribution' })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Counted at/)).not.toBeInTheDocument();
  });
});

describe('RFC-62 R8 TraitPage species tabs', () => {
  it('opens on the species with data, one row per species with its records', async () => {
    await openPage();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Species with data',
      'Species missing data',
    ]);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1]).toHaveAttribute('aria-selected', 'false');
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ mode: 'with', cursor: undefined, limit: 50 }),
      ),
    );

    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(
      within(rows[0] as HTMLElement)
        .getAllByRole('columnheader')
        // Each header is a sort button whose arrow is decorative (issue #316).
        .map((th) => th.textContent?.replace(/[↕↑↓]/, '')),
    ).toEqual(['Species', 'Family', 'Records']);
    const cells = within(rows[1] as HTMLElement).getAllByRole('cell');
    expect(
      within(cells[0] as HTMLElement).getByRole('link', { name: 'Adenanthera pavonina' }),
    ).toHaveAttribute('href', `/app/species/${TRAIT_SPECIES_WITH_DATA.id}`);
    expect(cells[1]).toHaveTextContent('Fabaceae');
    expect(cells[2]).toHaveTextContent('4');
    expect(cells[2]).toHaveTextContent('dioecious 3 · hermaphrodite 1');
  });

  it('prints the species RFC-77 summary with the unit (issue #316)', async () => {
    dataset.fetchTraitSpecies.mockResolvedValue(page([TRAIT_SPECIES_UNDECIDED]));
    await openPage(SEED_MASS_DETAIL);
    const cells = within((await screen.findAllByRole('row'))[1] as HTMLElement).getAllByRole(
      'cell',
    );
    expect(cells[2]).toHaveTextContent('Median 1.75 mg (midpoint of the range)');
  });

  it('counts and summaries are independent: no count still shows the summary, no summary just the count', async () => {
    dataset.fetchTraitSpecies.mockResolvedValue(
      page([
        { ...TRAIT_SPECIES_WITH_DATA, summary: null },
        {
          ...TRAIT_SPECIES_WITH_DATA,
          id: TRAIT_SPECIES_MISSING.id,
          canonicalName: 'Ceiba pentandra',
          recordCount: null,
        },
      ]),
    );
    await openPage();
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    const withoutSummary = within(rows[1] as HTMLElement).getAllByRole('cell')[2];
    expect(withoutSummary).toHaveTextContent('4');
    expect(withoutSummary).not.toHaveTextContent('dioecious');
    const withoutCount = within(rows[2] as HTMLElement).getAllByRole('cell')[2];
    expect(withoutCount).toHaveTextContent('—');
    expect(withoutCount).toHaveTextContent('dioecious 3 · hermaphrodite 1');
  });

  it('switches to the species missing data, writes the mode into the URL and offers the first entry', async () => {
    const { router } = await openPage();
    dataset.fetchTraitSpecies.mockResolvedValue(page([TRAIT_SPECIES_MISSING]));
    await userEvent.click(screen.getByRole('tab', { name: 'Species missing data' }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual(expect.objectContaining({ mode: 'missing' })),
    );
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenLastCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ mode: 'missing' }),
      ),
    );
    expect(screen.getByRole('tab', { name: 'Species missing data' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    expect(
      within(rows[0] as HTMLElement)
        .getAllByRole('columnheader')
        .map((th) => th.textContent?.replace(/[↕↑↓]/, ''))
        .slice(0, 2),
    ).toEqual(['Species', 'Family']);
    expect(
      within(rows[1] as HTMLElement).getByRole('link', { name: 'Add the first entry' }),
    ).toHaveAttribute('href', `/app/species/${TRAIT_SPECIES_MISSING.id}?missing=true`);

    await userEvent.click(screen.getByRole('tab', { name: 'Species with data' }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual(
        expect.not.objectContaining({ mode: 'missing' }),
      ),
    );
  });

  it('opens on the tab the URL names', async () => {
    dataset.fetchTraitSpecies.mockResolvedValue(page([TRAIT_SPECIES_MISSING]));
    await openPage(SEXUAL_SYSTEM_DETAIL, '?mode=missing');
    expect(screen.getByRole('tab', { name: 'Species missing data' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ mode: 'missing' }),
      ),
    );
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveAttribute(
      'aria-labelledby',
      screen.getByRole('tab', { name: 'Species missing data' }).id,
    );
  });

  it('narrows both tables by the taxonomy filters and mirrors them in the URL', async () => {
    const { router } = await openPage();
    await screen.findByRole('option', { name: FAMILY.name });
    await userEvent.selectOptions(screen.getByLabelText('Family'), FAMILY.id);
    await waitFor(() =>
      expect(router.state.location.search).toEqual(
        expect.objectContaining({ familyId: FAMILY.id }),
      ),
    );
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenLastCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ familyId: FAMILY.id }),
      ),
    );

    await userEvent.type(screen.getByLabelText('Search species'), 'Adenanthera');
    await waitFor(() =>
      expect(router.state.location.search).toEqual(
        expect.objectContaining({ q: 'Adenanthera', familyId: FAMILY.id }),
      ),
    );
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenLastCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ q: 'Adenanthera' }),
      ),
    );
  });

  it('filters the species with data by a state, from the State select or a Distribution chip (issue #309)', async () => {
    const DIOECIOUS = '018f6a5e-7c3d-7a2b-9c1e-4f5a6b7c8e12';
    const HERMAPHRODITE = '018f6a5e-7c3d-7a2b-9c1e-4f5a6b7c8e11';
    const { router } = await openPage();
    await userEvent.selectOptions(screen.getByLabelText('State'), DIOECIOUS);
    await waitFor(() =>
      expect(router.state.location.search).toEqual(expect.objectContaining({ level: DIOECIOUS })),
    );
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenLastCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ mode: 'with', levelId: DIOECIOUS }),
      ),
    );

    const chips = screen.getByRole('list', { name: 'Level distribution' });
    await userEvent.click(
      within(chips).getByRole('link', { name: 'Show the species with hermaphrodite' }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toEqual(
        expect.objectContaining({ level: HERMAPHRODITE }),
      ),
    );
    expect(screen.getByLabelText('State')).toHaveValue(HERMAPHRODITE);

    // A species missing the trait has no state: the missing tab drops it.
    await userEvent.click(screen.getByRole('tab', { name: 'Species missing data' }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual(
        expect.not.objectContaining({ level: expect.anything() }),
      ),
    );
    expect(screen.queryByLabelText('State')).not.toBeInTheDocument();
    expect(dataset.fetchTraitSpecies).toHaveBeenLastCalledWith(
      SEXUAL_SYSTEM_DETAIL.id,
      expect.objectContaining({ mode: 'missing', levelId: undefined }),
    );
  });

  it("a species' record count opens its records on the trait, and a record opens the record (issue #311)", async () => {
    await openPage();
    await userEvent.click(
      await screen.findByRole('button', {
        name: `See the 4 records of ${TRAIT_SPECIES_WITH_DATA.canonicalName}`,
      }),
    );
    const drawer = await screen.findByRole('dialog', { name: 'sexual system' });
    await waitFor(() =>
      expect(dataset.fetchRecordGroups).toHaveBeenCalledWith(
        expect.objectContaining({
          speciesId: TRAIT_SPECIES_WITH_DATA.id,
          traitId: SEXUAL_SYSTEM_DETAIL.id,
        }),
      ),
    );
    await userEvent.click(await within(drawer).findByRole('button', { name: 'dioecious' }));
    expect(await screen.findByRole('dialog', { name: 'Record' })).toBeInTheDocument();
    expect(dataset.fetchRecord).toHaveBeenCalledWith(RECORD.id);
  });

  it('sorts the table from its headers: a new column ascending, the same one again descending (issue #316)', async () => {
    const { router } = await openPage();
    await userEvent.click(await screen.findByRole('button', { name: /Records/ }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual(expect.objectContaining({ sort: 'records' })),
    );
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenLastCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ sort: 'records' }),
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: /Records/ }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual(
        expect.objectContaining({ sort: 'records', order: 'desc' }),
      ),
    );
    await waitFor(() =>
      expect(dataset.fetchTraitSpecies).toHaveBeenLastCalledWith(
        SEXUAL_SYSTEM_DETAIL.id,
        expect.objectContaining({ sort: 'records', order: 'desc' }),
      ),
    );
  });

  it('says so when a tab has no species, each in its own words', async () => {
    dataset.fetchTraitSpecies.mockResolvedValue(page([]));
    const { router } = await openPage();
    expect(await screen.findByText('No species have data for this trait yet.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Species missing data' }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual(expect.objectContaining({ mode: 'missing' })),
    );
    expect(
      await screen.findByText('Every visible species has data for this trait.'),
    ).toBeInTheDocument();
  });

  it('RFC-13 R4 shows a failed species page in the tab panel, under the header', async () => {
    dataset.fetchTraitSpecies.mockRejectedValue(new ApiError(403, 'PERMISSION_DENIED', 'x'));
    await openPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You do not have permission to do this.',
    );
    expect(definition('Species with data')).toHaveTextContent('12');
  });
});

describe('RFC-76 R8 TraitPage maps section', () => {
  it('shows the completeness thumbnail and a link to the trait’s maps page', async () => {
    maps.useMaps.mockReturnValue(
      mapsResult([
        {
          traitId: SEXUAL_SYSTEM_DETAIL.id,
          kind: 'completeness',
          levelId: null,
          regions: 3,
          computedAt: '2026-10-23T03:00:00.000Z',
        },
      ]),
    );
    await openPage();
    const section = screen.getByRole('heading', { name: 'Maps' }).closest('section') as HTMLElement;
    expect(
      within(section).getByRole('img', { name: 'Data completeness map of sexual system' }),
    ).toBeInTheDocument();
    expect(
      within(section).getByRole('link', { name: 'See all maps for this trait →' }),
    ).toHaveAttribute('href', `/app/maps?trait=${SEXUAL_SYSTEM_DETAIL.key}`);
  });

  it('shows the link alone when the trait has maps but no completeness row', async () => {
    maps.useMaps.mockReturnValue(
      mapsResult([
        {
          traitId: SEXUAL_SYSTEM_DETAIL.id,
          kind: 'prevalence',
          levelId: '018f6a5e-7c3d-7a2b-9c1e-4f5a6b7c8e11',
          regions: 3,
          computedAt: '2026-10-23T03:00:00.000Z',
        },
      ]),
    );
    await openPage();
    const section = screen.getByRole('heading', { name: 'Maps' }).closest('section') as HTMLElement;
    expect(within(section).queryByRole('img')).not.toBeInTheDocument();
    expect(
      within(section).getByRole('link', { name: 'See all maps for this trait →' }),
    ).toHaveAttribute('href', `/app/maps?trait=${SEXUAL_SYSTEM_DETAIL.key}`);
  });

  it('shows no "Maps" heading at all when the trait has no maps', async () => {
    await openPage();
    expect(screen.queryByRole('heading', { name: 'Maps' })).not.toBeInTheDocument();
  });
});

describe('RFC-79 R7 TraitPage phylogeny', () => {
  const COMPLETENESS = {
    traitId: SEXUAL_SYSTEM_DETAIL.id,
    kind: 'completeness' as const,
    levelId: null,
    regions: 3,
    computedAt: '2026-10-23T03:00:00.000Z',
  };
  const OWN = {
    key: `shares_${SEXUAL_SYSTEM_DETAIL.key}_family`,
    traitId: SEXUAL_SYSTEM_DETAIL.id,
    categoryKey: null,
    version: '5',
  };
  const OTHER = {
    key: 'shares_seed_mass_family',
    traitId: '018f6a5e-7c3d-7a2b-9c1e-4f5a6b7c8fff',
    categoryKey: null,
    version: '5',
  };

  it('with maps and a figure: "Maps and phylogeny", both side by side, and a link to Phylogenies', async () => {
    maps.useMaps.mockReturnValue(mapsResult([COMPLETENESS]));
    phylo.usePhylogenies.mockReturnValue(phyloResult([OWN]));
    await openPage();
    const section = screen
      .getByRole('heading', { name: 'Maps and phylogeny' })
      .closest('section') as HTMLElement;
    expect(within(section).getByRole('img', { name: /Data completeness map/ })).toBeInTheDocument();
    expect(within(section).getByRole('img', { name: /^Phylogeny/ })).toHaveAttribute(
      'src',
      `/api/phylogenies/files/${OWN.key}?size=display&v=5`,
    );
    expect(within(section).getByRole('link', { name: 'See on Phylogenies →' })).toHaveAttribute(
      'href',
      `/app/phylogenies?trait=${SEXUAL_SYSTEM_DETAIL.key}`,
    );
  });

  it('draws the figure whole in the map thumbnail frame, so both stand the same size', async () => {
    maps.useMaps.mockReturnValue(mapsResult([COMPLETENESS]));
    phylo.usePhylogenies.mockReturnValue(phyloResult([OWN]));
    await openPage();
    const figure = screen.getByRole('img', { name: /^Phylogeny/ });
    expect(figure.parentElement).toHaveClass(...MAP_FRAME.split(' '));
    expect(figure).toHaveClass('object-contain', 'h-full', 'w-full');
  });

  it('with only a figure: "Phylogeny"', async () => {
    phylo.usePhylogenies.mockReturnValue(phyloResult([OWN]));
    await openPage();
    expect(screen.getByRole('heading', { name: 'Phylogeny' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'See all maps for this trait →' })).toBeNull();
  });

  it('with only maps, on a platform that has figures: "Maps", no note', async () => {
    maps.useMaps.mockReturnValue(mapsResult([COMPLETENESS]));
    phylo.usePhylogenies.mockReturnValue(phyloResult([OTHER]));
    await openPage();
    expect(screen.getByRole('heading', { name: 'Maps' })).toBeInTheDocument();
    expect(screen.queryByText(/Phylogenies are not available/)).toBeNull();
  });

  it('with maps, on a platform with no figures: the note beside the map', async () => {
    maps.useMaps.mockReturnValue(mapsResult([COMPLETENESS]));
    await openPage();
    const section = screen.getByRole('heading', { name: 'Maps' }).closest('section') as HTMLElement;
    expect(
      within(section).getByText('Phylogenies are not available on TreeRepro yet.'),
    ).toBeInTheDocument();
  });

  it('with neither: no section', async () => {
    phylo.usePhylogenies.mockReturnValue(phyloResult([OTHER]));
    await openPage();
    expect(screen.queryByRole('heading', { name: /^(Maps|Phylogeny)/ })).toBeNull();
  });

  it('clicking the phylogeny opens the viewer', async () => {
    phylo.usePhylogenies.mockReturnValue(phyloResult([OWN]));
    await openPage();
    await userEvent.click(screen.getByRole('button', { name: /open .*full size/i }));
    expect(
      screen.getByRole('dialog', { name: humaniseKey(SEXUAL_SYSTEM_DETAIL.key) }),
    ).toBeInTheDocument();
  });
});

describe('RFC-13 R3 TraitPage breadcrumb', () => {
  it('trails Data › Traits › category › trait, the category linking to its filtered list', async () => {
    await openPage();
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(trail).toHaveTextContent('Data');
    expect(within(trail).getByRole('link', { name: 'Traits' })).toHaveAttribute(
      'href',
      '/app/traits',
    );
    expect(within(trail).getByRole('link', { name: 'Reproductive system' })).toHaveAttribute(
      'href',
      '/app/traits?categoryKey=reproductive_system',
    );
    expect(within(trail).getByText('sexual system')).toHaveAttribute('aria-current', 'page');
    expect(within(trail).queryAllByRole('link', { current: 'page' })).toHaveLength(0);
  });
});
