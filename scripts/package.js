'use strict';
/** Builds mc-region-tool-<version>.zip from the committed files: npm run package */

const { execFileSync } = require('child_process');
const { version, files } = require('../package.json');

const name = `mc-region-tool-${version}.zip`;
execFileSync('git', ['archive', '--format=zip', '--prefix=mc-region-tool/', `--output=${name}`, 'HEAD', '--', 'package.json', ...files], { stdio: 'inherit' });
console.log(`Wrote ${name}`);
