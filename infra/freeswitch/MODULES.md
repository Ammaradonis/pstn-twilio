# Module lists — read this before adding or removing a module

FreeSWITCH has **two different files both called "modules.conf"**, and confusing them breaks
the build in a way whose error message points nowhere near the cause.

| File                                     | Format                                                   | Read by                | Purpose                 |
| ---------------------------------------- | -------------------------------------------------------- | ---------------------- | ----------------------- |
| `modules.build.conf` (this directory)    | plain paths under `src/mod/`, one per line, `#` disables | `configure`, `make`    | **What gets compiled.** |
| `conf/autoload_configs/modules.conf.xml` | XML `<load module="…"/>`                                 | FreeSWITCH at start-up | **What gets loaded.**   |

They must contain the same set of modules. The image build asserts it.

## Three things that cost real build failures

### 1. The build file is a path list, not XML

FreeSWITCH's `src/mod/Makefile.am` derives each module's _directory_ from the build list, so
XML lines make it resolve a directory that is not a directory. The symptom is not a parse
error: `make` recurses into `src/mod` and then reports a misleading
`Makefile:723: *** missing separator`.

### 2. It must contain NO comments at all — not even harmless-looking ones

`src/mod/Makefile.am` does `grep -w $modname modules.conf` to locate a module's source
directory. A **comment line that mentions a module name** is matched instead of the real entry,
and the recipe then operates on a comment. Keeping the comment "out of the module name" is not
enough: the correct answer is **no comments in `modules.build.conf`, ever**.

The definitive evidence from this deployment:

| `modules.build.conf` contents               | Result                                                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 15 bare module paths, no comments           | **built successfully**                                                                                                                               |
| same 15, plus two explanatory comment lines | `make` failed immediately, `0` modules compiled, `Makefile:630: all-recursive Error 1` and then the misleading `Makefile:723: *** missing separator` |

The failure is not proportional to the comment: **any** comment breaks it, and the error names
neither the comment nor the module list. Documentation therefore belongs here, in this file.

### 3. `make` must be run at the repository root

`src/mod/Makefile` contains `-include modules.inc`, and `modules.inc` — which defines
`OUR_MODULES` — is generated **by the root Makefile** from the build list. Running
`make -C src/mod` as an entry point therefore starts with `OUR_MODULES` undefined, and the
result is infinite self-recursion: `make[1] Entering directory '…/src/mod'`, `make[2]`, `make[3]`
… with no other output. This looks like a corrupted Makefile and is not; it is simply the wrong
entry point. Use `make` at the root (which is what the Dockerfile does).

## Adding a module

1. Find its group: `ls src/mod/` then `ls src/mod/<group>/ | grep <name>`.
   Note that `mod_tone_stream`, `mod_sndfile`, `mod_native_file` and `mod_local_stream` live
   under `formats/`, not `applications/` — an easy mistake.
2. Add `<group>/<module>` to `modules.build.conf`.
3. Add `<load module="<module>"/>` to `conf/autoload_configs/modules.conf.xml`.
4. Rebuild. The build fails loudly if a listed module did not produce a `.so`.

## Why the current list is minimal

`mod_xml_cdr`, `mod_httapi`, `mod_curl`, `mod_shout`, `mod_hash`, `mod_loopback` and
`mod_valet_parking` are deliberately absent. Each is a module that is not used, and an unused
module is attack surface plus a dependency to keep patched. `mod_xml_cdr` in particular has no
retention bound on its error spool, so a dead delivery target grows a file per leg forever —
not loading it removes that failure mode rather than needing a reaper for it.

`mod_verto` is absent on purpose: SIP over WSS is served by `mod_sofia`'s own `wss-binding`, so
no Verto profile is needed, and `mod_verto` would drag in `libks` as a hard build dependency.
