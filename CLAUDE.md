# CLAUDE.md: MC Region Tool

Technical overview for coding assistants and for people who want to work on the tool. What it does for users is in `README.md`.

## Project overview

A local Node.js tool with a browser UI at `localhost:25599` for merging, rearranging, trimming and repairing Minecraft: Java Edition worlds. Worlds are laid out on a visual map. The tool works out which region files of the target world change, builds them chunk by chunk, rewrites every absolute coordinate stored inside the moved chunks, and swaps the files in so that the change can be undone.

**Priorities, in this order:** never lose anything of a world, tell the truth about what happened, be easy to use, be fast.

---

## Stack

- **Runtime:** Node.js 18+, CommonJS, `node:http`, worker threads. **No dependencies**, no build step.
- **UI:** one page, `public/index.html`, vanilla JS and a canvas.
- **Tests:** `node --test` (built in).
- **Start:** `start.bat` (Windows), `start.command` (macOS), `start.sh` (Linux/macOS), or `node server.js [--port n] [--no-open]`
- **Port:** 25599, or the next free one

---

## File structure

```
server.js            entry: options, port, finding a copy that is already running
public/index.html    the entire UI: HTML + inline <style> + inline <script>
src/
  http.js            web server: token, Host check, CSP, JSON bodies
  api.js             every /api/ route, background jobs
  worlds.js          finding and reading worlds, all folder layouts, launchers, lock check
  versions.js        data version -> release name, last version with the old folder layout
  plan.js            layout -> which regions to rebuild from what, conflicts, warnings
  compose.js         builds one region (terrain, mobs, villages) from its layers; runs in a worker
  relocate.js        rewrites the coordinates inside one chunk, heals stray ones
  apply.js           staging, swap, backup, rollback, undo, copy of a world. The ONLY file that writes to worlds.
  region.js nbt.js lz4.js mask.js     file formats
  preview.js colors.js png.js tiles.js  terrain pictures and their cache
  demo.js            generated practice worlds
  pool.js worker.js  worker threads
scripts/package.js   builds the release zip
tests/               helpers.js builds small worlds; crash-child.js dies in the middle of a write
docs/images/         screenshots for the README, made with the practice worlds
```

There are **no separate CSS or JS files for the UI**. Everything is inline in `index.html`. This is an intentional choice for portability (single file, no build step).

---

## Data flow

```
Start page: pick the world to change          POST /api/open    -> dims, regions, chunk masks
  Add worlds, drag, select, erase             all in the browser, nothing is written
    Review                                    POST /api/plan    -> totals, conflicts, warnings
      Apply                                   POST /api/apply   -> job id, then GET /api/job
        [copy the world]  apply.duplicate
        plan.buildPlan    exact jobs, read fresh from disk
        compose           every job in a worker, into region-tool/staging/<id>/
        apply.commit      journal, then per file: current -> backup, staged -> world
History: undo, undo and adjust, redo          POST /api/undo
```

---

## Critical data structures

### Project (sent to /api/plan and /api/apply, saved in layout files and in backups)

```js
{ format: 2,
  target: { path, name },
  dims: { "minecraft:overworld": {
    policy: "top" | "newest",                   // who wins where layers overlap
    rules:  { "x,z": { first: layerId | "home", alone } },  // per destination region
    repair: [ "x,z" ],                          // regions to heal
    layers: [ {                                 // highest priority first
      id, name, world,                          // world = path
      ox, oz,                                   // offset in CHUNKS, not regions
      only: null | { "x,z": 1 | mask },         // use only these chunks (source coordinates)
      skip: { "x,z": 1 | mask },                // leave these out
      hidden, newIds: "auto" | true | false,
      group, part, copy, color, locked, follow  // UI only, ignored by the server
    } ] } } }
```

- The world being changed takes part as a layer like any other. Its id is **`home`**, its offset is 0 and it cannot move. Deleting an area means adding it to `home.skip`. Moving an area means adding it to `home.skip` and making a new layer with `only` set to it.
- A **mask** is 128 bytes in base64, one bit per chunk: bit `x + z * 32`, lowest bit first. `1` stands for the whole region.
- In the browser a layer has `path` instead of `world`, and `shape: { only, skip }`. `toProject()` and `openProject()` translate. **Documents and layers are never changed in place**; every change makes a new document, which is what makes undo work.

### Backup, inside the world

```
<world>/region-tool/
  journal.json                 exists only while files are being swapped
  state.json                   which state of the history the world is in
  staging/<id>/<dim>/<kind>/   new files, checked before the swap
  backups/<id>/manifest.json   what was done, and the project it was done with
  backups/<id>/files/<dim>/<kind>/r.x.z.mca
  set-aside/<id>/              files the game made while a change was interrupted
```

`<dim>` is the dimension id with `:` and `/` replaced by `+`. Manifests are never trusted: paths are built only from a checked dimension id, a known layout, a kind and a file name.

Fields of a manifest: `seq` counts up and gives the order (a clock can be set back), `here` and `there` name the two states the change connects (see "Writing safely"), `ops` lists `{ dim, kind, file, action: "replace" | "create" | "delete", after: { size, mtime } }`, `layouts` notes the folder style each dimension had, `replaces` names the backup an undo has taken over, and `project` is the layout the change was made with.

---

## Coordinates

- **Region**: `r.X.Z.mca` covers chunks `X*32` to `X*32+31` and blocks `X*512` to `X*512+511`.
- **Chunk**: `xPos`, `zPos` in the NBT, `Position` in entity files. Offsets of layers are in chunks.
- **Block**: what players see with F3.
- `destination = source + offset`. There is no separate origin any more.
- Nether offsets are one eighth of the Overworld's. The UI links them with `follow`.

---

## Relocation: the most critical logic

Moving a chunk means rewriting **every absolute position stored inside it**. Terrain is stored relative to the chunk; what lives in it is not. `relocate(kind, nbt, move)` handles:

| File | What moves |
|---|---|
| `region/` | `xPos`/`zPos`, block entities, block and fluid ticks, structure starts and references, upgrade ticks, mobs in saves before 1.17 |
| `entities/` | `Position`, and for each mob: `Pos`, passengers, home, job site, leash, hive, item frame block and so on |
| `poi/` | `pos` of each record |
| inside items | lodestone compasses, spawners, nested entities, following the dimension they point into |

Rules:

- Numbers are overwritten in place. **Unknown data is never touched.**
- New vanilla fields go into the lists at the top of `relocate.js` with a test.
- Mod data under unknown names is shifted only if it has a known position shape, points close to its own chunk, and is far enough from 0, 0 that a relative offset cannot look the same. Otherwise it is left alone and counted as `unsure`.
- **Healing:** contents that are off by a multiple of 512 blocks come from region files that were only renamed, by hand or by version 1. Healing is part of every move, and "Repair" is a move by zero.
- Beehives store bees with a `Pos` that is NOT absolute. Structure blocks have relative `posX/posZ`. Both stay as they are; there are tests.
- Chunks over 1 MB: since 1.15 in `.mcc` files, in older Forge and Spigot worlds inside the region file with a sector count of 255. `build()` keeps each world in its own style.
- When the same chunks end up in a world twice, the copy's mobs get new UUIDs (`salt`), because the game deletes one of two mobs with the same UUID.

Terrain, mobs and villages of one chunk always come from the **same layer**. Unfinished chunks never win over finished ones.

---

## Dimension folders

| | Overworld | Nether | End |
|---|---|---|---|
| up to 1.21.11 | `region/` | `DIM-1/region/` | `DIM1/region/` |
| 26.1 and later | `dimensions/minecraft/overworld/region/` | `.../the_nether/region/` | `.../the_end/region/` |
| Spigot, Paper | `world/region/` | `world_nether/DIM-1/region/` | `world_the_end/DIM1/region/` |
| mods, datapacks | `dimensions/<namespace>/<path>/region/`, before 1.16 `DIM<n>/region/` | | |

`entities/` and `poi/` always sit next to `region/`. `findDimensions()` handles all of it, `newDimension()` decides where a dimension that does not exist yet is created.

---

## Writing safely

1. Build and verify all new files in `staging/`. Until then the world is untouched.
2. Refuse if the game has the world open (`isInUse`), or if an earlier change was interrupted (`pending`).
3. Write the **journal first**, then the manifest.
4. For each file: **move** the current one into the backup, then **move** the new one in. `move()` never overwrites.
5. Remove the **journal last**. If it is still there when the world is opened again, `recover()` puts everything back.

The order in 3 and 5 matters. A backup without a journal is always complete, and one without a manifest has not moved a single file.

- Undo is the same procedure with a backup as the source, so it can be undone too.
- **The history is a tree, not a stack.** Each change is an edge between two states, `here` and `there`; its backup holds the files that lead to `there`. The world is at the state named in `state.json`, normally the `here` end of the newest change. Undoing walks along the edge and turns it around. To reach a state further away, `treeOf().pathTo()` gives the edges to walk along, and only those. Deleting a backup also deletes what can only be reached through it (`beyond()`).
- Nothing outside `region-tool/` is ever deleted, only moved into a backup. The one exception is a file that exists twice, byte for byte, after a crash while copying between two drives.
- Files that the game saved after a crash go to `set-aside/` when the old state is restored. `after` tells whether a file is still the one the tool wrote.
- An error is always reported as an error, also when the user has clicked Cancel in the meantime.

---

## Server and security

- Listens on `127.0.0.1` only. Every `/api/` call except `/api/ping` needs the header `X-Token`; the token is new on each start and only appears in the page.
- `{{TOKEN}}`, `{{NONCE}}` and `{{VERSION}}` in `index.html` are filled in when it is served. The security policy blocks inline handlers (`onclick="..."`), inline `style="..."` and all outside requests.
- Names, paths and NBT from worlds are untrusted. In the UI they go through `h()`, which only makes text nodes. **No `innerHTML`.**
- Programs are started with an argument list, never through a shell command built from input.

---

## Legal

- No code, textures, sounds, logos or worlds from the game, also not in screenshots. Block colours are our own approximations.
- "Minecraft" must not be the first or dominant word of the tool's name.
- This notice stays on the start page, in About and in the README: *Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.*
- MIT License.

---

## Known past bugs (DO NOT REPEAT)

### 1. Duplicate function definitions
The most persistent class of bug. `str.replace()` patching on a live file caused function bodies to appear twice. The first copy was always broken (unclosed braces from template literals confusing brace counters), causing it to swallow all subsequent function definitions. `tests/page.test.js` now checks that the script parses and that no function is defined twice. A quick check by hand:

```python
def count_braces_no_strings(s):
    depth = 0; in_s = in_d = in_t = False; i = 0
    while i < len(s):
        c = s[i]
        if c == '\\' and (in_s or in_d or in_t): i += 2; continue
        if c == "'" and not in_d and not in_t: in_s = not in_s
        elif c == '"' and not in_s and not in_t: in_d = not in_d
        elif c == '`' and not in_s and not in_d: in_t = not in_t
        elif not in_s and not in_d and not in_t:
            if c == '{': depth += 1
            elif c == '}': depth -= 1
        i += 1
    return depth
```

It does not understand comments and regular expressions, so an apostrophe in a comment throws it off. Trust the parser over this.

### 2. Client and server disagreeing
Two patches used different names for the same thing. There is exactly one format now, the project above, read by `readProject()` and written by `toProject()`. Change both together, and `openProject()` as well.

### 3. A function body replaced by accident
The conflict list was once overwritten while patching its neighbour, and showed empty cards. After editing `index.html`, look at what you changed in a browser.

### 4. An offset applied in one place but not in another
The preview and the final result once used different offsets. Everything is now computed once, by `buildPlan()`, for both the review and the write.

### 5. Moving the chunk but not its contents
Version 1 changed `xPos`/`zPos` and little else. Chests, mobs and villages stayed behind at their old coordinates. Any change to `relocate.js` needs a test that reads the result back.

### 6. Counting a failure as a success
Chunks that could not be read were copied blindly and reported as done. Whatever could not be done must reach the user. The same goes for region files that cannot be opened.

### 7. A repair that removes something
An early version of Repair dropped chunks it could not read. What is in the world already and cannot be understood stays exactly as it is.

---

## Workflow for making changes

1. **Read the code first**, always the current state of what you are about to change.
2. **Replace carefully.** Match the exact text; if a replacement does not land, the old code silently remains.
3. **`npm test`.** It takes a few seconds and covers formats, relocation, crashes at every step of a write, undo, folder layouts, security, and the static checks on `index.html`.
4. **Look at it in a browser** if you touched the UI. Start with `MC_REGION_TOOL_CACHE=/some/folder node server.js` and use "Practise first".
5. **Commit, then `npm run package`** builds the release zip from the committed files. Pushing a tag such as `v2.0.0` makes GitHub do the same and draft a release.

Never test on a world that matters to somebody.

---

## Ideas, not implemented

- Run the game's `--forceUpgrade` from the tool (at the moment the result page explains how)
- Rotate a world by 90 degrees (every block state with a direction would have to turn)
- Bring over players, maps and scoreboards from added worlds
- Blend terrain where worlds meet
- Read region files in the Linear format
