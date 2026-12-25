# MC Region Tool

**Merge, move, trim and repair Minecraft: Java Edition worlds on a map of your own terrain.**
It runs on your computer and opens in your browser. Every change can be undone.

> **NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.**

![Two worlds placed next to a third one on the map](docs/images/merge.webp)

## What you can do with it

- **Merge worlds.** Put several worlds on one map, drag them where you want them, and write them into one world. Chests, signs, mobs, villages and portals come along and keep working.
- **Rearrange a world you already have.** Select an area and move it, copy it, delete it, or keep nothing but that area. This also works on a world you merged long ago.
- **Make a world smaller.** Let the tool find the areas where nobody ever spent time, then remove them.
- **Repair a world.** Recover chests, signs, mobs and villages in worlds whose region files were renamed by hand, or merged with version 1 of this tool.
- **Change your mind.** Whatever a change replaces is kept. Undo it, or undo it and get your layout back to adjust it.

![Moving a part of a world somewhere else](docs/images/rearrange.webp)

## Get started

1. Install [Node.js](https://nodejs.org), version 18 or newer. It is free. Nothing else is needed.
2. Download the latest version from the **Releases** page and unpack it. If there is none yet, use **Code, Download ZIP**.
3. Start it:
   - **Windows:** double-click `start.bat`
   - **macOS:** double-click `start.command`. If macOS refuses to open it, type `sh ` in Terminal, drag `start.sh` into the window and press Enter.
   - **Linux:** run `./start.sh`

Your browser opens `http://localhost:25599`. Keep the other window open while you work.

Not sure yet? **Practise first** on the start page makes three small worlds you can take apart without touching your own.

### Merge worlds

1. Close Minecraft, or stop the server.
2. Pick the world that should receive the others. A new, empty world is fine too.
3. **Add world**, and choose one or more. Each one is placed in the nearest free spot.
4. Drag them around, or type an exact distance. The Nether follows at one eighth of the distance, so portals keep leading to the right place. **Where did my base go?** translates old coordinates into new ones.
5. **Review changes** shows what will happen and lets you decide who wins wherever worlds overlap. Write to the world itself, or to a copy.
6. Open the world in Minecraft and have a look around.

### Change a world later

Open any world, choose the select tool (`S`) and draw a box. Drag the selection to move it, or use the buttons to delete it, copy it, or keep only that part. `C` switches between steps of a region (512 blocks) and a chunk (16 blocks).

To adjust an earlier merge, open **History** and choose **Undo and adjust**. The world goes back to what it was, and the layout you used opens again.

### Fix a world merged with version 1

Version 1 of this tool moved the land but left the contents of many chests, signs, mobs and villages at their old coordinates, so they looked empty or missing in the game. Open the world, click its name in the list and choose **Check for damage**. The contents are still in the files, and **Repair** puts them back in place. If you still have the original worlds, merging them again gives the best result.

## What moves with the land, and what does not

| Comes along | Stays behind |
|---|---|
| Terrain, biomes and light | Players: inventories, ender chests, positions and respawn points. The world you write to keeps its own. |
| Chests, signs, spawners, beehives and all other blocks with contents | Filled maps. They are numbered per world, so a map from an added world shows something else. |
| Mobs, villagers, item frames, paintings, vehicles, dropped items | Coordinates written in commands, command blocks and datapacks |
| Villages: beds, workstations and bells, and which villager owns them | Scoreboards, teams, raids, the dragon fight, `/forceload`, the world border |
| Portals, if the Nether moves by exactly one eighth | What mods keep in files of their own, such as land claims |
| Lodestone compasses in chests and item frames | Lists of structures from before 1.13. Fortresses and monuments from then may stop spawning their special mobs. |
| Structures, so fortresses and monuments keep their special mobs | |
| Running water, redstone timers and the like | |

Some things to expect:

- Where two worlds meet there is a visible edge. The tool does not blend terrain.
- New land is generated with the seed of the world you write to.
- Mods: positions that machines remember are moved when they can be recognised without doubt. The result tells you when something near 0, 0 could not be. Look at modded machines before you build on.
- Modded worlds up to 1.12.2 store blocks by number, and each world can number the blocks of its mods differently. The tool compares the numbers and warns you, but it cannot translate them.

## Compatibility

| | |
|---|---|
| Worlds | Java Edition, 1.2 up to 26.x. Old chunks keep their format, and the game converts them when it loads them. |
| Folder layouts | Singleplayer, vanilla servers, Spigot and Paper with their separate Nether and End folders, dimensions from mods and datapacks, and the layout used since 26.1 |
| Storage | Gzip, Zlib, LZ4 and uncompressed chunks, and oversized chunks in `.mcc` files |
| Finds the worlds of | Minecraft Launcher, Prism Launcher, CurseForge, Modrinth App, ATLauncher, GDLauncher and MultiMC. Any other folder can be picked by hand, for example that of a server. |
| Runs on | Windows, macOS and Linux with Node.js 18 or newer, in any browser from mid-2023 or later |
| Not supported | Bedrock Edition, worlds from before 1.2 (`.mcr`), region files in the Linear format |

Mixing versions is fine as long as you open the result with the newest version involved, or a later one. To convert all chunks at once instead of one by one, use **Edit World, Optimize World** in the game, or start a server once with `--forceUpgrade`.

**How this was checked.** Real region files from 2013 and from versions 1.8.9 to 1.21.1 were merged and read back with an unrelated library, which found every chest, mob, tick and structure reference where it should be. The separate mob and village files of newer versions, and the layout of 26.x, are tested with generated worlds only. The automatic tests run on Windows, macOS and Linux, but they do not start the game itself. If something looks wrong in your world, please open an issue.

## Is my world safe?

- New files are built and checked first. Until all of them are ready, your world is not touched.
- Nothing is overwritten. Files that are replaced move to `region-tool/backups` inside the world folder, and **History** takes you back to any earlier state and forward again.
- If the computer crashes halfway, the tool notices the next time you open the world and offers to put everything back. Should you have played in between, what the game saved there is kept as well.
- It refuses to write to a world that is open in Minecraft. It cannot notice a server on another computer or in a container, so stop those yourself.
- Worlds you add are only ever read.

All software has bugs, and backups inside a world folder do not help when the disk fails. **Keep a separate copy of every world you care about.**

Backups take up space. You can delete them under **History**, or delete the whole `region-tool` folder once you are happy with the result.

## Privacy

Everything stays on your computer. The tool makes no internet connections, collects nothing, and only accepts connections from the computer it runs on. Other websites in your browser cannot use it. [SECURITY.md](SECURITY.md) has the details.

## Legal

This is free software under the [MIT License](LICENSE). It comes without any warranty.

NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT. Minecraft is a trademark of Mojang Synergies AB. The name is only used to say what the tool works with. This project contains no code, textures, sounds or worlds from the game; the practice worlds are generated by the tool itself.

Only edit worlds that are yours or that you have permission to change. Builds belong to the people who made them, so ask before you merge someone's world into a public server. The [Minecraft EULA](https://www.minecraft.net/eula) and [usage guidelines](https://www.minecraft.net/usage-guidelines) still apply to what you do with the result.

## Options

```
node server.js [--port <number>] [--no-open]
```

`--port` uses another port than 25599, and `--no-open` does not open the browser. Previews of your terrain are cached; **About and legal** in the menu shows where, and can clear them.

## Contributing

Bug reports, ideas and code are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how the tool is built and tested.
