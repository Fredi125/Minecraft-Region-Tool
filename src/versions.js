'use strict';
/**
 * Data versions of the releases, used to name chunks and worlds that do not say
 * which version wrote them. Worlds saved by 1.9 or later carry a readable name in
 * level.dat, which always takes precedence over this table.
 */

const RELEASES = [
  [169, '1.9'], [175, '1.9.1'], [176, '1.9.2'], [183, '1.9.3'], [184, '1.9.4'],
  [510, '1.10'], [511, '1.10.1'], [512, '1.10.2'],
  [819, '1.11'], [921, '1.11.1'], [922, '1.11.2'],
  [1139, '1.12'], [1241, '1.12.1'], [1343, '1.12.2'],
  [1519, '1.13'], [1628, '1.13.1'], [1631, '1.13.2'],
  [1952, '1.14'], [1957, '1.14.1'], [1963, '1.14.2'], [1968, '1.14.3'], [1976, '1.14.4'],
  [2225, '1.15'], [2227, '1.15.1'], [2230, '1.15.2'],
  [2566, '1.16'], [2567, '1.16.1'], [2578, '1.16.2'], [2580, '1.16.3'], [2584, '1.16.4'], [2586, '1.16.5'],
  [2724, '1.17'], [2730, '1.17.1'],
  [2860, '1.18'], [2865, '1.18.1'], [2975, '1.18.2'],
  [3105, '1.19'], [3117, '1.19.1'], [3120, '1.19.2'], [3218, '1.19.3'], [3337, '1.19.4'],
  [3463, '1.20'], [3465, '1.20.1'], [3578, '1.20.2'], [3698, '1.20.3'], [3700, '1.20.4'], [3837, '1.20.5'], [3839, '1.20.6'],
  [3953, '1.21'], [3955, '1.21.1'], [4080, '1.21.2'], [4082, '1.21.3'], [4189, '1.21.4'], [4325, '1.21.5'],
  [4435, '1.21.6'], [4438, '1.21.7'], [4440, '1.21.8'], [4554, '1.21.9'], [4556, '1.21.10'], [4671, '1.21.11'],
  [4786, '26.1'], [4788, '26.1.1'], [4790, '26.1.2'], [4903, '26.2'], [5023, '26.3'], [5136, '26.4'], [5141, '26.4.1'],
];

/** Last release that kept the Nether and End in DIM-1 and DIM1. */
const LAST_CLASSIC_LAYOUT = 4671;

/** Mobs moved from region/ to entities/ in this release. */
const ENTITIES_SPLIT = 2724;

/** @returns {string|null} "1.20.4", "1.20.4+" for snapshots in between, or null */
function versionName(dataVersion) {
  if (dataVersion === null || dataVersion === undefined) return null;
  if (dataVersion < RELEASES[0][0]) return 'before 1.9';
  let name = null, exact = false;
  for (const [dv, label] of RELEASES) {
    if (dv > dataVersion) break;
    name = label;
    exact = dv === dataVersion;
  }
  return exact ? name : `${name}+`;
}

module.exports = { versionName, RELEASES, LAST_CLASSIC_LAYOUT, ENTITIES_SPLIT };
