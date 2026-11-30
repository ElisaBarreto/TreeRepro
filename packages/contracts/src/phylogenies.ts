import { z } from 'zod';

/**
 * One phylogeny figure a viewer may see: `key` is its file name without the
 * extension; a trait's figure carries `traitId`, a category's coverage figure
 * `categoryKey`; `version` is the PNG's mtime in ms.
 * @rfc RFC-79 R1, R2
 */
export const phylogenyFigureSchema = z.strictObject({
  key: z.string(),
  traitId: z.uuid().nullable(),
  categoryKey: z.string().nullable(),
  version: z.string(),
});
/** @rfc RFC-79 R2 */
export type PhylogenyFigure = z.infer<typeof phylogenyFigureSchema>;

/** `GET /api/phylogenies`: category coverage first, then by trait key. @rfc RFC-79 R2 */
export const phylogeniesResponseSchema = z.array(phylogenyFigureSchema);

/** `GET /api/phylogenies/files/:key`: a key, never a path. @rfc RFC-79 R3 */
export const phylogenyFileParamSchema = z.strictObject({
  key: z.string().regex(/^[A-Za-z0-9_]+$/),
});

/** @rfc RFC-79 R3 */
export const phylogenyFileQuerySchema = z.strictObject({
  size: z.enum(['display', 'full']),
  v: z.string().optional(),
});
