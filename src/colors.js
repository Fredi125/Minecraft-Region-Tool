'use strict';
/**
 * Map colours for blocks, chosen by eye for this tool. Nothing here is taken from
 * the game's files. Blocks that are not listed get a colour from words in their
 * name, which also covers most mods.
 */

/** Dyes, used for wool, concrete, terracotta, glass, carpets, beds... */
const DYES = {
  white: 0xe2e5e6, light_gray: 0x91918b, gray: 0x45494d, black: 0x1b1c20, brown: 0x72492c, red: 0xa02b26,
  orange: 0xe87a1c, yellow: 0xf0c22e, lime: 0x72b522, green: 0x566c22, cyan: 0x1b8791, light_blue: 0x42a9d2,
  blue: 0x393d98, purple: 0x7a30a6, magenta: 0xb84aae, pink: 0xe891aa,
};

const WOODS = {
  dark_oak: 0x4a3120, pale_oak: 0xddd2cd, oak: 0xa38552, spruce: 0x73573a, birch: 0xc3b27d, jungle: 0xa0764f,
  acacia: 0xa75d38, mangrove: 0x763a33, cherry: 0xdfb2a9, bamboo: 0xc2ab55, crimson: 0x65354a, warped: 0x2f6a65,
};

const LEAVES = {
  dark_oak: 0x3e6724, pale_oak: 0x788079, oak: 0x4d7a30, spruce: 0x3b5b3a, birch: 0x668143, jungle: 0x408126,
  acacia: 0x6b7e32, mangrove: 0x4e782f, cherry: 0xe3a8c1, flowering_azalea: 0x7a7350, azalea: 0x5e7a39,
};

/** Seen through: the block underneath decides the colour. */
const CLEAR = /(^|_)(air|barrier|light|structure_void|torch|rail|lever|button|tripwire|tripwire_hook|string|wire|pressure_plate|sign|banner|flower|sapling|tulip|orchid|dandelion|poppy|daisy|bluet|allium|cornflower|lily_of_the_valley|torchflower|wither_rose|rose_bush|peony|lilac|sunflower|propagule|vine|vines|ladder|lichen|petals|litter|sprouts|roots|fungus|scaffolding|pot|candle|head|skull|chain|bars|lantern|end_rod|tall_dry_grass|short_dry_grass|bush|eyeblossom|buds?|cluster|repeater|comparator|frogspawn|sea_pickle|turtle_egg|sniffer_egg|glass|glass_pane|deadbush|dead_bush|red_mushroom|brown_mushroom|crimson_roots|nether_portal|moving_piston|spore_blossom|hanging_moss|resin_clump)$/;

const WATER = new Set(['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);

const WATER_COLOR = 0x3f69c4;

/** One line per colour: hex, then the blocks that use it. */
const TABLE = `
6f9a49 grass_block short_grass tall_grass grass fern large_fern
5e7539 moss_block moss_carpet
a3a99f pale_moss_block pale_moss_carpet
84623f dirt
755839 coarse_dirt
92694e rooted_dirt
6b4c2b podzol
786b72 mycelium
403d42 mud muddy_mangrove_roots
6f4d2d farmland
99814b dirt_path grass_path
d9cc9b sand suspicious_sand sandstone smooth_sandstone cut_sandstone chiseled_sandstone
bb6728 red_sand red_sandstone smooth_red_sandstone cut_red_sandstone chiseled_red_sandstone
857f7b gravel suspicious_gravel
9da2ae clay
7d7d7d stone smooth_stone cobblestone infested_stone
95694f granite polished_granite
bcbcbe diorite polished_diorite
868789 andesite polished_andesite
505054 deepslate cobbled_deepslate polished_deepslate
6b6c63 tuff polished_tuff
dcddd8 calcite
6c7559 mossy_cobblestone mossy_stone_bricks
4a4a4a bedrock
171121 obsidian
22133a crying_obsidian
f1f6f7 snow snow_block powder_snow
93b5e8 ice frosted_ice
8bafe6 packed_ice
74a4ee blue_ice
d8661f lava flowing_lava
c8791f pumpkin carved_pumpkin jack_o_lantern
73932a melon
a88e2a hay_block
567c31 cactus
8fb56b sugar_cane
658f2e bamboo
a7943f wheat
5d8c33 carrots potatoes beetroots pumpkin_stem melon_stem attached_pumpkin_stem attached_melon_stem sweet_berry_bush
2b6b33 lily_pad big_dripleaf small_dripleaf big_dripleaf_stem
6e2f2e netherrack
301a1e nether_bricks nether_brick
47100f red_nether_bricks
523f30 soul_sand
4c3b2f soul_soil
515155 basalt polished_basalt smooth_basalt
2c262c blackstone polished_blackstone gilded_blackstone
822223 crimson_nylium
2f7166 warped_nylium
75100f nether_wart_block nether_wart
1c7876 warped_wart_block
ee964e shroomlight
b08a5a glowstone
8f4422 magma_block
e9e3dc quartz_block smooth_quartz quartz quartz_bricks quartz_pillar chiseled_quartz_block
d9dca2 end_stone end_stone_bricks
a77da7 purpur_block purpur_pillar purpur
61405f chorus_plant chorus_flower
966351 bricks brick
79787a stone_bricks stone_brick
649e94 prismarine prismarine_bricks prismarine_brick
38594d dark_prismarine
abc6bc sea_lantern
c1be50 sponge wet_sponge
d8d8d8 iron_block
f0cc46 gold_block bell
6be2da diamond_block beacon
38c45f emerald_block
a81f0f redstone_block redstone_lamp
2a4a9e lapis_block
18181a coal_block
453f43 netherite_block ancient_debris
a68a72 raw_iron_block
d9a636 raw_gold_block
9b6b4f raw_copper_block
bd6e54 copper_block copper cut_copper waxed_copper_block waxed_cut_copper
a07f6a exposed_copper exposed_cut_copper
6d986f weathered_copper weathered_cut_copper
55a085 oxidized_copper oxidized_cut_copper
93714f brown_mushroom_block
c43631 red_mushroom_block
c9c2b7 mushroom_stem
12232a sculk sculk_catalyst sculk_sensor sculk_shrieker sculk_vein
8663b8 amethyst_block budding_amethyst
856c5e dripstone_block pointed_dripstone
e0752a resin_block resin_bricks resin_brick
c9bfa0 bone_block
96694a chest trapped_chest barrel crafting_table bookshelf chiseled_bookshelf lectern composter jukebox note_block loom beehive bee_nest cartography_table fletching_table
5f5f62 furnace blast_furnace smoker dispenser dropper observer piston sticky_piston piston_head hopper cauldron anvil chipped_anvil damaged_anvil stonecutter grindstone smithing_table brewing_stand
2f5f59 ender_chest enchanting_table
a8b87b spawner monster_spawner
e6ddcb cake
5f8d4b slime_block
eca23c honey_block honeycomb_block
c25a2a campfire fire soul_campfire soul_fire
9b4fb0 end_portal end_gateway end_portal_frame
b5a98f terracotta_plain
9a6348 terracotta hardened_clay
`;

const NAMED = new Map();
for (const line of TABLE.trim().split('\n')) {
  const [hex, ...names] = line.split(' ');
  for (const n of names) NAMED.set(n, parseInt(hex, 16));
}

const mixed = (a, b, t) => {
  const ch = (s) => Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
};

const pick = (table, name) => { for (const k of Object.keys(table)) if (name.startsWith(`${k}_`) || name.includes(`_${k}_`) || name === k) return table[k]; return null; };

/** Ordered from specific to general; the first match wins. */
const HINTS = [
  [/ore$/, (n) => (n.includes('deepslate') ? NAMED.get('deepslate') : n.includes('nether') || n.includes('quartz') ? NAMED.get('netherrack') : NAMED.get('stone'))],
  [/leaves|foliage|canopy/, (n) => pick(LEAVES, n) ?? 0x4d7a30],
  [/grass|turf|sod/, () => 0x6f9a49],
  [/moss/, () => 0x5e7539],
  [/water/, () => WATER_COLOR],
  [/lava|magma|molten/, () => 0xc45a20],
  [/snow|frost/, () => 0xeef4f6],
  [/ice/, () => 0x93b5e8],
  [/coral/, (n) => (n.includes('dead') ? 0x857f7b : pick(DYES, n) ?? 0xc2568a)],
  [/deepslate|slate/, () => 0x505054],
  [/red_sand/, () => 0xbb6728],
  [/sand/, () => 0xd9cc9b],
  [/dirt|soil|mud|earth|peat/, () => 0x84623f],
  [/copper/, (n) => NAMED.get(/oxidized|weathered|exposed/.exec(n)?.[0].concat('_copper')) ?? 0xbd6e54],
  [/quartz|marble|limestone/, () => 0xdcd8d0],
  [/basalt|blackstone|scoria/, () => 0x3a363a],
  [/log|wood|stem|hyphae|plank|fence|door|gate|slab|stairs|sign|shelf|boat|crate|post/, (n) => pick(WOODS, n)],
  [/stone|rock|cobble|gravel|shale|gneiss|concrete|cement|asphalt/, () => 0x7d7d7d],
  [/brick|roof|tile/, () => 0x966351],
  [/steel|iron|metal|machine|casing|pipe|conveyor|gear|engine/, () => 0x8d9196],
  [/gold|brass/, () => 0xd9b24a],
  [/crop|plant|bush|reed|cane/, () => 0x6b8f3a],
  [/wood|plank|log/, () => 0x8c6b43],
];

const cache = new Map();

/** @returns {number} 0xRRGGBB, or -1 when the block should be seen through */
function colorOf(id) {
  let c = cache.get(id);
  if (c === undefined) { c = lookup(id); cache.set(id, c); }
  return c;
}

function lookup(id) {
  const name = id.slice(id.indexOf(':') + 1);
  if (NAMED.has(name)) return NAMED.get(name);
  if (WATER.has(name)) return WATER_COLOR;

  // Coloured blocks before the see-through test, so stained glass shows its colour.
  const dye = Object.keys(DYES).sort((a, b) => b.length - a.length).find((d) => name.startsWith(`${d}_`));
  if (dye && /wool|carpet|concrete|bed$|shulker_box|stained_glass|terracotta/.test(name)) {
    return /terracotta/.test(name) && !/glazed/.test(name) ? mixed(DYES[dye], 0x96603f, 0.5) : DYES[dye];
  }
  if (CLEAR.test(name) || /^potted_/.test(name)) return -1;

  // Slabs, stairs and walls look like what they are made of.
  const base = name.replace(/^(infested|waxed|chiseled|cracked|polished|smooth|cut|stripped|petrified)_/, '').replace(/_(slab|stairs|wall|fence|fence_gate|trapdoor|door|bricks|tiles|pillar)$/, '');
  if (base !== name) { const c = lookup(base); if (c !== 0 && c !== -1 && !UNKNOWN.has(c)) return c; }
  const wood = pick(WOODS, name);
  if (wood !== null && !/leaves/.test(name)) return wood;
  for (const [re, fn] of HINTS) if (re.test(name)) { const c = fn(name); if (c !== null && c !== undefined) return c; }

  // Unknown: a muted colour that at least stays the same everywhere.
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  const c = ((112 + (h & 31)) << 16) | ((106 + ((h >> 5) & 31)) << 8) | (100 + ((h >> 10) & 31));
  UNKNOWN.add(c);
  return c;
}
const UNKNOWN = new Set();

const isWater = (id) => WATER.has(id.slice(id.indexOf(':') + 1));

// ── Saves before 1.13 store numbers instead of names ─────────────────────────

const OLD = {};
`1 stone|2 grass_block|3 dirt|4 cobblestone|5 oak_planks|6 oak_sapling|7 bedrock|8 water|9 water|10 lava|11 lava|12 sand|13 gravel|14 stone|15 stone|16 stone|17 oak_log|18 oak_leaves|19 sponge|20 glass|21 stone|22 lapis_block|23 dispenser|24 sandstone|25 note_block|26 red_bed|27 rail|28 rail|29 piston|30 air|31 grass|32 dead_bush|33 piston|34 piston|35 #wool|36 air|37 dandelion|38 poppy|39 brown_mushroom|40 red_mushroom|41 gold_block|42 iron_block|43 stone|44 stone|45 bricks|46 red_wool|47 bookshelf|48 mossy_cobblestone|49 obsidian|50 torch|51 fire|52 spawner|53 oak_stairs|54 chest|55 redstone_wire|56 stone|57 diamond_block|58 crafting_table|59 wheat|60 farmland|61 furnace|62 furnace|63 oak_sign|64 oak_door|65 ladder|66 rail|67 cobblestone|68 oak_sign|69 lever|70 stone_pressure_plate|71 iron_block|72 oak_pressure_plate|73 stone|74 stone|75 torch|76 torch|77 stone_button|78 snow|79 ice|80 snow_block|81 cactus|82 clay|83 sugar_cane|84 jukebox|85 oak_fence|86 pumpkin|87 netherrack|88 soul_sand|89 glowstone|90 nether_portal|91 jack_o_lantern|92 cake|93 repeater|94 repeater|95 #stained_glass|96 oak_trapdoor|97 stone|98 stone_bricks|99 brown_mushroom_block|100 red_mushroom_block|101 iron_bars|102 glass|103 melon|104 pumpkin_stem|105 melon_stem|106 vine|107 oak_fence_gate|108 bricks|109 stone_bricks|110 mycelium|111 lily_pad|112 nether_bricks|113 nether_bricks|114 nether_bricks|115 nether_wart|116 enchanting_table|117 brewing_stand|118 cauldron|119 end_portal|120 end_portal_frame|121 end_stone|122 obsidian|123 redstone_lamp|124 redstone_lamp|125 oak_planks|126 oak_planks|127 oak_log|128 sandstone|129 stone|130 ender_chest|131 tripwire|132 tripwire|133 emerald_block|134 spruce_planks|135 birch_planks|136 jungle_planks|137 orange_terracotta|138 beacon|139 cobblestone|140 flower_pot|141 carrots|142 potatoes|143 oak_button|144 skeleton_skull|145 anvil|146 chest|147 gold_block|148 iron_block|149 comparator|150 comparator|151 oak_slab|152 redstone_block|153 netherrack|154 hopper|155 quartz_block|156 quartz_block|157 rail|158 dropper|159 #terracotta|160 #stained_glass|161 acacia_leaves|162 acacia_log|163 acacia_planks|164 dark_oak_planks|165 slime_block|166 air|167 iron_block|168 prismarine|169 sea_lantern|170 hay_block|171 #carpet|172 terracotta|173 coal_block|174 packed_ice|175 grass|176 white_banner|177 white_banner|178 repeater|179 red_sandstone|180 red_sandstone|181 red_sandstone|182 red_sandstone|183 spruce_planks|184 birch_planks|185 jungle_planks|186 dark_oak_planks|187 acacia_planks|188 spruce_planks|189 birch_planks|190 jungle_planks|191 dark_oak_planks|192 acacia_planks|193 spruce_door|194 birch_door|195 jungle_door|196 acacia_door|197 dark_oak_door|198 end_rod|199 chorus_plant|200 chorus_flower|201 purpur_block|202 purpur_pillar|203 purpur_block|204 purpur_block|205 purpur_block|206 end_stone_bricks|207 beetroots|208 dirt_path|209 end_gateway|210 purple_terracotta|211 green_terracotta|212 frosted_ice|213 magma_block|214 nether_wart_block|215 red_nether_bricks|216 bone_block|217 air|218 observer|251 #concrete|252 #concrete`
  .split('|').forEach((e) => { const [n, name] = e.split(' '); OLD[n] = name; });
for (let i = 219; i <= 234; i++) OLD[i] = `${['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'][i - 219]}_shulker_box`;
for (let i = 235; i <= 250; i++) OLD[i] = `${['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'][i - 235]}_concrete`;

const META_DYES = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];

/** Name for a numeric block, good enough for a map. */
function oldName(id, meta) {
  if (id === 0) return 'air';
  const name = OLD[id];
  if (!name) return `block_${id}`;
  if (name[0] === '#') return `${META_DYES[meta & 15]}_${name.slice(1)}`;
  if (id === 18) return ['oak', 'spruce', 'birch', 'jungle'][meta & 3].concat('_leaves');
  if (id === 161) return meta & 1 ? 'dark_oak_leaves' : 'acacia_leaves';
  if (id === 5) return `${['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak'][meta & 7] || 'oak'}_planks`;
  if (id === 12 && meta === 1) return 'red_sand';
  if (id === 3) return ['dirt', 'coarse_dirt', 'podzol'][meta] || 'dirt';
  if (id === 1) return ['stone', 'granite', 'granite', 'diorite', 'diorite', 'andesite', 'andesite'][meta] || 'stone';
  return name;
}

module.exports = { colorOf, isWater, oldName, mixed, WATER_COLOR };
