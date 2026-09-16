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
 * usage: gen-fixture <out.dwg>
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "config.h"
#include <dwg.h>
#include <dwg_api.h>

int
main (int argc, char **argv)
{
  Dwg_Data *dwg;
  Dwg_Object *mspace;
  Dwg_Object_BLOCK_HEADER *hdr;
  dwg_point_3d a, b, c;
  const dwg_point_2d poly[5] = { { 0.0, 0.0 }, { 0.0, 40.0 }, { -40.0, 40.0 },
                                 { -40.0, 0.0 }, { 0.0, 0.0 } };

  if (argc < 2)
    {
      fprintf (stderr, "usage: gen-fixture <out.dwg>\n");
      return 2;
    }

  dwg = dwg_new_Document (R_2000, 0 /* metric */, 0 /* tracelevel */);
  if (!dwg)
    {
      fprintf (stderr, "dwg_new_Document failed\n");
      return 1;
    }
  mspace = dwg_model_space_object (dwg);
  if (!mspace || !mspace->tio.object)
    {
      fprintf (stderr, "no model space\n");
      return 1;
    }
  hdr = mspace->tio.object->tio.BLOCK_HEADER;

  a.x = 0.0; a.y = 0.0; a.z = 0.0;
  b.x = 100.0; b.y = 0.0; b.z = 0.0;
  dwg_add_LINE (hdr, &a, &b);

  c.x = 50.0; c.y = 50.0; c.z = 0.0;
  dwg_add_CIRCLE (hdr, &c, 20.0);
  dwg_add_ARC (hdr, &c, 30.0, 0.0, 1.5707963267948966);
  dwg_add_LWPOLYLINE (hdr, 5, poly);

  dwg->header.version = R_2000;
  if (dwg_write_file (argv[1], dwg) >= DWG_ERR_CRITICAL)
    {
      fprintf (stderr, "write failed: %s\n", argv[1]);
      return 1;
    }
  printf ("wrote %s (header.version=%d)\n", argv[1], (int)dwg->header.version);
  return 0;
}
