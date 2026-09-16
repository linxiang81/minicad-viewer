/*
 * blockstats.c — how much geometry is hidden behind INSERT / DIMENSION?
 *
 * Native (not wasm) probe for the DWG plan. For every DWG given on the command
 * line it walks LibreDWG's ownership chains (get_first_owned_entity /
 * get_next_owned_entity, both public in dwg.h) to count:
 *   ms      = entities owned by *Model_Space (what parseDXF can see today)
 *   ins     = model-space INSERT count, and the entities their blocks own
 *   dim     = model-space DIMENSION count, and the entities their blocks own
 *   blocks  = all block definitions in the file, and their total entities
 *
 * This quantifies the value of B-native (walk the document model, expand
 * INSERT/DIMENSION) over B (DWG -> DXF -> parseDXF, which drops INSERT).
 * It also exercises the exact traversal a B-native implementation would use.
 *
 * build (native, WSL — 本项目 WSL 目录都在 ~/dev/minicad-viewer 下，见 AGENTS §5):
 *   PROJ=~/dev/minicad-viewer
 *   gcc -O2 -o "$PROJ/scratch/blockstats" tools/dwg-wasm/blockstats.c \
 *     -I"$PROJ/libredwg-src/include" -I"$PROJ/libredwg-src/src" -I"$PROJ/libredwg-build-native/src" \
 *     "$PROJ/libredwg-build-native/libredwg.a" -lm
 * LibreDWG is GPL-3.0-or-later; local analysis tool, not shipped.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "config.h"
#include <dwg.h>
#include <dwg_api.h>

static int
owned_count (const Dwg_Object *hdr)
{
  const Dwg_Object *e;
  int n = 0;
  if (!hdr)
    return -1;
  for (e = get_first_owned_entity (hdr); e; e = get_next_owned_entity (hdr, e))
    n++;
  return n;
}

static int
ref_owned_count (Dwg_Object_Ref *ref)
{
  if (!ref || !ref->obj)
    return -1;
  return owned_count (ref->obj);
}

int
main (int argc, char **argv)
{
  int i, c;
  long tot_ms = 0, tot_ins = 0, tot_ins_owned = 0, tot_dim = 0, tot_dim_owned = 0;
  long tot_blocks = 0, tot_block_owned = 0;
  long files = 0, failed = 0, ms_missing = 0;

  for (i = 1; i < argc; i++)
    {
      Dwg_Data dwg;
      Dwg_Object *ms;
      Dwg_Object_Ref *ms_ref;
      Dwg_Entity_INSERT **inserts;
      Dwg_Entity_MINSERT **minserts;
      int ms_owned = -1, ins_n = 0, ins_owned = 0, dim_n = 0, dim_owned = 0;
      int blk_n = 0, blk_owned = 0;

      memset (&dwg, 0, sizeof (dwg));
      if (dwg_read_file (argv[i], &dwg) >= DWG_ERR_CRITICAL)
        {
          failed++;
          dwg_free (&dwg);
          continue;
        }
      files++;

      ms = dwg_model_space_object (&dwg);
      ms_ref = dwg_model_space_ref (&dwg);
      if (ms)
        ms_owned = owned_count (ms);
      else
        ms_missing++;
      if (ms_owned < 0)
        ms_owned = 0;

      if (ms_ref)
        {
          inserts = dwg_getall_INSERT (ms_ref);
          if (inserts)
            {
              for (c = 0; inserts[c]; c++)
                {
                  int n = ref_owned_count (inserts[c]->block_header);
                  ins_n++;
                  if (n > 0)
                    ins_owned += n;
                }
              free (inserts);
            }
          minserts = dwg_getall_MINSERT (ms_ref);
          if (minserts)
            {
              for (c = 0; minserts[c]; c++)
                {
                  int n = ref_owned_count (minserts[c]->block_header);
                  ins_n++;
                  if (n > 0)
                    ins_owned += n * (int)minserts[c]->num_cols
                                 * (int)minserts[c]->num_rows;
                }
              free (minserts);
            }
        }

      /* every block definition in the file, via ownership chains */
      for (c = 0; c < (int)dwg.num_objects; c++)
        {
          Dwg_Object *o = &dwg.object[c];
          int n;
          if (o->supertype != DWG_SUPERTYPE_OBJECT || !o->tio.object
              || o->fixedtype != DWG_TYPE_BLOCK_HEADER)
            continue;
          n = owned_count (o);
          if (n > 0)
            {
              blk_n++;
              blk_owned += n;
              /* model-space block is not "hidden" geometry */
              if (ms == o)
                {
                  blk_owned -= n;
                  if (blk_owned < 0)
                    blk_owned = 0;
                  blk_n--;
                }
            }
        }

      /* DIMENSION entities: their rendered geometry lives in an anon block */
      if (ms)
        {
          static const int dim_types[] = {
            DWG_TYPE_DIMENSION_LINEAR, DWG_TYPE_DIMENSION_ALIGNED,
            DWG_TYPE_DIMENSION_ANG2LN, DWG_TYPE_DIMENSION_ANG3PT,
            DWG_TYPE_DIMENSION_DIAMETER, DWG_TYPE_DIMENSION_RADIUS,
            DWG_TYPE_DIMENSION_ORDINATE,
          };
          const Dwg_Object *e;
          for (e = get_first_owned_entity (ms); e; e = get_next_owned_entity (ms, e))
            {
              for (c = 0; c < (int)(sizeof (dim_types) / sizeof (dim_types[0])); c++)
                if (e->fixedtype == dim_types[c])
                  {
                    Dwg_Object_Ref *blk = NULL;
                    int n;
                    if (e->tio.entity->tio.DIMENSION_common)
                      blk = e->tio.entity->tio.DIMENSION_common->block;
                    n = ref_owned_count (blk);
                    dim_n++;
                    if (n > 0)
                      dim_owned += n;
                  }
            }
        }

      tot_ms += ms_owned;
      tot_ins += ins_n;
      tot_ins_owned += ins_owned;
      tot_dim += dim_n;
      tot_dim_owned += dim_owned;
      tot_blocks += blk_n;
      tot_block_owned += blk_owned;

      printf ("%s\tms=%d\tins=%d(ins_owned=%d)\tdim=%d(dim_owned=%d)\tblocks=%d(blk_owned=%d)\n",
              argv[i], ms_owned, ins_n, ins_owned, dim_n, dim_owned, blk_n, blk_owned);
      dwg_free (&dwg);
    }

  printf ("\n=== TOTALS ===\n");
  printf ("files=%ld failed=%ld ms_missing=%ld\n", files, failed, ms_missing);
  printf ("model_space_owned=%ld\n", tot_ms);
  printf ("inserts=%ld insert_block_owned=%ld\n", tot_ins, tot_ins_owned);
  printf ("dimensions=%ld dimension_block_owned=%ld\n", tot_dim, tot_dim_owned);
  printf ("other_blocks=%ld other_block_owned=%ld\n", tot_blocks, tot_block_owned);
  if (tot_ms > 0)
    {
      printf ("1level_total=%ld  (+%.1f%% over model space)\n",
              tot_ms + tot_ins_owned + tot_dim_owned,
              100.0 * (double)(tot_ins_owned + tot_dim_owned) / (double)tot_ms);
      printf ("insert_gain=%.1fx  all_blocks_gain=%.1fx\n",
              (double)tot_ins_owned / (double)tot_ms,
              (double)tot_block_owned / (double)tot_ms);
    }
  return 0;
}
