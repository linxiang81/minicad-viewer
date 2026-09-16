/*
 * dwg2dxf-wasm.c: memory-in / memory-out DWG -> ASCII DXF wrapper around
 * LibreDWG, for the WeChat mini program viewer (DWG support plan, stage A2).
 *
 * Output is always ASCII DXF (dwg_write_dxfb is never called), target
 * version selectable by the caller (default R2000). Mirrors the read/write
 * sequence of programs/dwg2dxf.c, but with FILE* redirected to the Emscripten
 * in-memory filesystem so the whole conversion stays inside the Worker.
 *
 * LibreDWG is GPL-3.0-or-later; this file is a derivative work and is only
 * built into the separate pkg-dwg subpackage artifact.
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "config.h"
#include <dwg.h>
#include "out_dxf.h"

#ifdef __EMSCRIPTEN__
#  include <emscripten.h>
#  define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#  define EXPORT
#endif

#define IN_PATH "/dwg_in.dwg"
#define OUT_PATH "/dwg_out.dxf"

/* last human readable failure, ASCII, for the worker's `fatal` channel */
static char g_last_error[512];

static unsigned char *g_out = NULL;
static int g_out_len = 0;

static void
set_error (const char *msg, int code)
{
  snprintf (g_last_error, sizeof (g_last_error), "%s (0x%x)", msg, code);
  g_last_error[sizeof (g_last_error) - 1] = '\0';
}

static void
clear_output (void)
{
  if (g_out)
    {
      free (g_out);
      g_out = NULL;
    }
  g_out_len = 0;
}

EXPORT const char *
dwg_last_error (void)
{
  return g_last_error;
}

EXPORT unsigned char *
dwg_out_ptr (void)
{
  return g_out;
}

EXPORT int
dwg_out_len (void)
{
  return g_out_len;
}

EXPORT void
dwg_out_free (void)
{
  clear_output ();
}

/*
 * Stable target-version indices so the JS bridge does not depend on enum
 * values: 0=r12, 1=r14, 2=r2000, 3=r2004, 4=r2007, 5=r2010, 6=r2013, 7=r2018,
 * negative = keep the source version.
 */
EXPORT int
dwg_version_code (int idx)
{
  switch (idx)
    {
    case 0:
      return R_12;
    case 1:
      return R_14;
    case 2:
      return R_2000;
    case 3:
      return R_2004;
    case 4:
      return R_2007;
    case 5:
      return R_2010;
    case 6:
      return R_2013;
    case 7:
      return R_2018;
    default:
      return -1;
    }
}

/*
 * Returns 0 on success (g_out/g_out_len set), otherwise a negative stage code
 * (-1 bad args, -2/-3 input FS write, -4 critical read error, -5 output FS,
 * -6 DXF read back). The raw LibreDWG error bitmask is kept in g_last_error.
 */
EXPORT int
dwg_to_dxf (const unsigned char *in, int len, int version)
{
  Dwg_Data dwg;
  Bit_Chain dat = { 0 };
  FILE *fh;
  long out_size;
  int error;

  clear_output ();
  g_last_error[0] = '\0';

  if (!in || len <= 0)
    {
      set_error ("empty input", 0);
      return -1;
    }

  fh = fopen (IN_PATH, "wb");
  if (!fh)
    {
      set_error ("cannot open scratch input", 0);
      return -2;
    }
  if (fwrite (in, 1, (size_t)len, fh) != (size_t)len)
    {
      fclose (fh);
      set_error ("short scratch write", 0);
      return -3;
    }
  fclose (fh);

  memset (&dwg, 0, sizeof (dwg));
  dwg.opts = 0; /* silence LibreDWG tracing for release builds */
  error = dwg_read_file (IN_PATH, &dwg);
  if (error >= DWG_ERR_CRITICAL)
    {
      set_error ("libredwg read failed", error);
      dwg_free (&dwg);
      return -4;
    }

  if (version >= 0)
    {
      if (dwg.header.from_version != dwg.header.version)
        dwg.header.from_version = dwg.header.version;
      dwg.header.version = (Dwg_Version_Type)version;
    }
  dat.version = dwg.header.version;
  dat.from_version = dwg.header.from_version;

  fh = fopen (OUT_PATH, "wb");
  if (!fh)
    {
      set_error ("cannot open scratch output", 0);
      dwg_free (&dwg);
      return -5;
    }
  dat.fh = fh;
  /* ASCII only: dwg_write_dxfb would emit binary DXF, which parseDXF rejects */
  error = dwg_write_dxf (&dat, &dwg);
  fclose (fh);
  dwg_free (&dwg);

  if (error >= DWG_ERR_CRITICAL)
    {
      set_error ("libredwg dxf write failed", error);
      return -5;
    }

  fh = fopen (OUT_PATH, "rb");
  if (!fh)
    {
      set_error ("cannot reopen scratch output", 0);
      return -6;
    }
  if (fseek (fh, 0, SEEK_END) != 0)
    {
      fclose (fh);
      set_error ("scratch output seek failed", 0);
      return -6;
    }
  out_size = ftell (fh);
  if (out_size <= 0)
    {
      fclose (fh);
      set_error ("empty dxf output", 0);
      return -6;
    }
  rewind (fh);
  g_out = (unsigned char *)malloc ((size_t)out_size);
  if (!g_out)
    {
      fclose (fh);
      set_error ("out of memory for dxf output", 0);
      return -6;
    }
  if (fread (g_out, 1, (size_t)out_size, fh) != (size_t)out_size)
    {
      fclose (fh);
      clear_output ();
      set_error ("short dxf read back", 0);
      return -6;
    }
  fclose (fh);
  g_out_len = (int)out_size;
  return 0;
}
