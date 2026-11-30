import {
  dataEnvelopeSchema,
  type PermissionKey,
  phylogeniesResponseSchema,
} from '@treerepro/contracts';
import { describe, expect, it } from 'vitest';
import { call, TEST_PLANT_ORIGIN, useTestApp } from '../../../../test/helpers/app.ts';
import {
  assignPlots,
  createPlot,
  createTrait,
  createTraitCategory,
} from '../../../../test/helpers/dataset.ts';
import { coverage, figure, figuresDir, shares } from '../../../../test/helpers/phylogenies.ts';
import { createRole } from '../../../../test/helpers/roles.ts';
import { loginAs } from '../../../../test/helpers/session.ts';
import { createUser } from '../../../../test/helpers/users.ts';

describe('RFC-79 R2, R3, R4 phylogeny routes', () => {
  const t = useTestApp();

  async function viewer(permissions: PermissionKey[] = ['dataset.read']) {
    const role = await createRole(t.db, { permissions });
    const { user } = await createUser(t.db, { roles: [role.id] });
    return { user, cookie: (await loginAs(t, user)).cookie };
  }

  async function fixture() {
    // Capitals, as in the dictionary's `fruit_color_RGB` (issue #441).
    const on = await createTrait(t.db, { key: `phy_on_RGB_${Date.now()}` });
    const off = await createTrait(t.db, { key: `phy_off_${Date.now()}`, active: false });
    const cat = await createTraitCategory(t.db);
    const dir = figuresDir([
      ...figure(coverage(cat.key)),
      ...figure(shares(on.key)),
      ...figure(shares(off.key)),
    ]);
    const { app } = t.build({ phylogeniesDir: dir });
    return { app, on, off, cat };
  }

  it('GET /api/phylogenies needs dataset.read', async () => {
    const { app } = await fixture();
    expect((await call(app, 'GET', '/api/phylogenies')).status).toBe(401);
    const { cookie } = await viewer(['users.read']);
    expect((await call(app, 'GET', '/api/phylogenies', { cookie })).status).toBe(403);
  });

  it('lists coverage and the visible traits; a plot-restricted viewer sees every figure', async () => {
    const { app, on, cat } = await fixture();
    const { user, cookie } = await viewer();
    const plot = await createPlot(t.db);
    await assignPlots(t.db, user.id, [plot.id], true);
    const res = await call(app, 'GET', '/api/phylogenies', { cookie });
    expect(res.status).toBe(200);
    const body = dataEnvelopeSchema(phylogeniesResponseSchema).parse(await res.json());
    expect(body.data.map((f) => f.key)).toEqual([coverage(cat.key), shares(on.key)]);
  });

  it('PlantRepro reads its own directory, empty here', async () => {
    const { app } = await fixture();
    const role = await createRole(t.db, { permissions: ['dataset.read'] });
    const { user } = await createUser(t.db, { roles: [role.id], platform: 'plantrepro' });
    const cookie = (await loginAs(t, user, { platform: 'plantrepro' })).cookie;
    const res = await call(app, 'GET', 'http://plantrepro.localhost/api/phylogenies', {
      cookie,
      origin: TEST_PLANT_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
  });

  it('size=display answers image/jpeg, revalidated on each use; size=full image/png', async () => {
    const { app, on, cat } = await fixture();
    const { cookie } = await viewer();
    const display = await call(
      app,
      'GET',
      `/api/phylogenies/files/${shares(on.key)}?size=display&v=1`,
      {
        cookie,
      },
    );
    expect(display.status).toBe(200);
    expect(display.headers.get('content-type')).toBe('image/jpeg');
    // Revalidated on every use, so a figure is never shown from the cache
    // to someone no longer signed in; an unchanged one costs a 304.
    expect(display.headers.get('cache-control')).toBe('private, no-cache');
    const etag = display.headers.get('etag') as string;
    expect(etag).toBeTruthy();
    const again = await call(
      app,
      'GET',
      `/api/phylogenies/files/${shares(on.key)}?size=display&v=1`,
      {
        cookie,
        headers: { 'if-none-match': etag },
      },
    );
    expect(again.status).toBe(304);
    expect(await display.text()).toBe(`treerepro/display/${shares(on.key)}.jpg`);
    const full = await call(app, 'GET', `/api/phylogenies/files/${coverage(cat.key)}?size=full`, {
      cookie,
    });
    expect(full.headers.get('content-type')).toBe('image/png');
    expect(await full.text()).toBe(`treerepro/${coverage(cat.key)}.png`);
  });

  it('an unknown key, or an inactive trait without dataset.read_inactive, is 404 PHYLOGENY_NOT_FOUND', async () => {
    const { app, off } = await fixture();
    const { cookie } = await viewer();
    for (const key of [shares('no_such_trait'), shares(off.key), off.key]) {
      const res = await call(app, 'GET', `/api/phylogenies/files/${key}?size=full`, { cookie });
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'PHYLOGENY_NOT_FOUND',
      );
    }
    const reader = await viewer(['dataset.read', 'dataset.read_inactive']);
    const res = await call(app, 'GET', `/api/phylogenies/files/${shares(off.key)}?size=full`, {
      cookie: reader.cookie,
    });
    expect(res.status).toBe(200);
  });

  it('never serves a path: traversal attempts are 400 or 404', async () => {
    const { app } = await fixture();
    const { cookie } = await viewer();
    for (const key of ['..%2F..%2Fetc%2Fpasswd', '..', 'a%2Fb', 'Coverage']) {
      const res = await call(app, 'GET', `/api/phylogenies/files/${key}?size=full`, { cookie });
      expect([400, 404]).toContain(res.status);
    }
  });

  it('size other than display or full is 400', async () => {
    const { app } = await fixture();
    const { cookie } = await viewer();
    const res = await call(app, 'GET', '/api/phylogenies/files/coverage_x_family?size=huge', {
      cookie,
    });
    expect(res.status).toBe(400);
  });
});
