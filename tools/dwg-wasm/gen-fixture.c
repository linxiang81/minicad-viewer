/*
 * gen-fixture.c — generate the DWG test fixture used by tools/unit-test.cjs and
 * tools/dwg-node-test.cjs, so no third-party drawing needs to be redistributed.
 *
 * Creates a small R2000 drawing with the four entity types the DWG path is
 * expected to render (LINE, CIRCLE, ARC, LWPOLYLINE) inside *Model_Space via
 * LibreDWG's public dwg_add_* API, then writes it with dwg_write_file.
 *
 * Geometry is chosen so the golden values are hand-checkable:
 *   LINE       (0,0)-(100,0)             length 100
 *   CIRCLE     center (50,50) r=20
 *   ARC        center (50,50) r=30, 0..90°
 *   LWPOLYLINE (0,0)(0,40)(-40,40)(-40,0)(0,0)   length 160
 * → bbox x[-40,100] y[0,80], 4 entities, single layer "0"
 *
 * build/run: tools/dwg-wasm/build-fixture.sh (native LibreDWG, not wasm)
 * LibreDWG is GPL-3.0-or-later; this generator is a derivative work.
 *
 * usage: gen-fixture <out.dwg> [solid-out.dwg]
 *
 * When a second path is given, a second drawing is written containing one LINE
 * plus one 3D solid (ACIS box). That file exercises the "3D 实体模型" notice:
 * the LINE renders, the box is invisible (no ACIS kernel in the viewer).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "config.h"
#include <dwg.h>
#include <dwg_api.h>

static Dwg_Object_BLOCK_HEADER *
model_space (Dwg_Data *dwg)
{
  Dwg_Object *mspace = dwg_model_space_object (dwg);
  if (!mspace || !mspace->tio.object)
    return NULL;
  return mspace->tio.object->tio.BLOCK_HEADER;
}

int
main (int argc, char **argv)
{
  Dwg_Data *dwg;
  Dwg_Object_BLOCK_HEADER *hdr;
  dwg_point_3d a, b, c;
  const dwg_point_2d poly[5] = { { 0.0, 0.0 }, { 0.0, 40.0 }, { -40.0, 40.0 },
                                 { -40.0, 0.0 }, { 0.0, 0.0 } };

  if (argc < 2)
    {
      fprintf (stderr, "usage: gen-fixture <out.dwg> [solid-out.dwg]\n");
      return 2;
    }

  dwg = dwg_new_Document (R_2000, 0 /* metric */, 0 /* tracelevel */);
  if (!dwg)
    {
      fprintf (stderr, "dwg_new_Document failed\n");
      return 1;
    }
  hdr = model_space (dwg);
  if (!hdr)
    {
      fprintf (stderr, "no model space\n");
      return 1;
    }

  a.x = 0.0; a.y = 0.0; a.z = 0.0;
  b.x = 100.0; b.y = 0.0; b.z = 0.0;
  dwg_add_LINE (hdr, &a, &b);

  c.x = 50.0; c.y = 50.0; c.z = 0.0;
  dwg_add_CIRCLE (hdr, &c, 20.0);
  dwg_add_ARC (hdr, &c, 30.0, 0.0, 1.5707963267948966);
  dwg_add_LWPOLYLINE (hdr, 5, poly);

  dwg->header.version = R_2000;
  remove (argv[1]); /* dwg_write_file 不覆盖已存在文件 */
  if (dwg_write_file (argv[1], dwg) >= DWG_ERR_CRITICAL)
    {
      fprintf (stderr, "write failed: %s\n", argv[1]);
      return 1;
    }
  printf ("wrote %s (header.version=%d)\n", argv[1], (int)dwg->header.version);

  if (argc > 2)
    {
      Dwg_Data *d2 = dwg_new_Document (R_2000, 0, 0);
      Dwg_Object_BLOCK_HEADER *h2 = d2 ? model_space (d2) : NULL;
      dwg_point_3d p1, p2, origin, normal;
      Dwg_Entity_3DSOLID *solid;
      if (!h2)
        {
          fprintf (stderr, "no model space for solids fixture\n");
          return 1;
        }
      p1.x = 0.0; p1.y = 0.0; p1.z = 0.0;
      p2.x = 50.0; p2.y = 0.0; p2.z = 0.0;
      dwg_add_LINE (h2, &p1, &p2);
      origin.x = 0.0; origin.y = 0.0; origin.z = 0.0;
      normal.x = 0.0; normal.y = 0.0; normal.z = 1.0;
      /* 3D 实体（ACIS box）：viewer 无 ACIS 内核 → 不渲染，只应触发提示 */
      solid = dwg_add_BOX (h2, &origin, &normal, 10.0, 20.0, 30.0);
      if (!solid)
        {
          fprintf (stderr, "dwg_add_BOX failed\n");
          return 1;
        }
      d2->header.version = R_2000;
      remove (argv[2]);
      if (dwg_write_file (argv[2], d2) >= DWG_ERR_CRITICAL)
        {
          fprintf (stderr, "write failed: %s\n", argv[2]);
          return 1;
        }
      printf ("wrote %s (LINE + 3DSOLID box)\n", argv[2]);
    }
  return 0;
}
