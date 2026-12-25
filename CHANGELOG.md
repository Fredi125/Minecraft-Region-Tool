# Changelog

## 2.0.0

A complete rewrite. **If you merged worlds with version 1, please read this.**

Version 1 changed the position of each chunk but left most of what is inside at the old coordinates. In the game, chests looked empty, signs blank, and mobs and villagers were missing. Nothing was lost: the contents are still in the files. Open such a world, choose **Check for damage**, then **Repair**. If you still have the original worlds, merging them again is even better, because a chest that was used again after the merge now has two sets of contents and only one can stay in the world.

### New

- A map with real terrain. Drag worlds, zoom, and see right away where they overlap.
- Edit any existing world: move, copy, delete or keep only a selected area, by region or by single chunk.
- Every change can be undone, also days later and also after a crash. An earlier merge can be reopened and adjusted.
- Write to the world itself or to a copy.
- The Nether follows the Overworld at one eighth of the distance, so portals stay linked.
- Find and remove areas nobody used.
- Check for damage and repair it.
- "Where did my base go?" translates old coordinates into new ones.
- Undo and redo for every step, keyboard shortcuts, layout files, and unfinished work is kept when you close the page.
- Practice worlds, so you can try things without risking your own.
- Finds the worlds of the common launchers, and opens any other folder.

### Fixed

- Everything in a chunk moves with it: block entities, mobs including those in saves from before 1.17, villages, scheduled ticks and structure data.
- Mobs and villagers always come from the same world as the land they stand on.
- The Nether and End of worlds up to 1.21.11 (`DIM-1`, `DIM1`) are found, as are the separate folders of Spigot and Paper, and the layout used since 26.1.
- Oversized chunks (`.mcc`) and LZ4 compression are supported.
- A chunk that cannot be read is reported instead of being counted as a success.
- An unfinished chunk no longer replaces a finished one.
- Regions far apart from each other no longer freeze the page.

### Removed

- The list of copy commands. They mixed up region, mob and village files, and running them could destroy a world.
- The Express dependency. There is nothing to install besides Node.js.
- The grass block icon, which came too close to Mojang's own artwork.

### Security

- Other websites can no longer reach the tool, and names of downloaded worlds can no longer run scripts in its page.

## 1.x

The first version: place worlds on a grid, and copy their region files under new names.
