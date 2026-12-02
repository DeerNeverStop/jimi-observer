'use strict';
const fs = require('node:fs');
const path = require('node:path');
async function launch() {
  const {release} = JSON.parse(fs.readFileSync(path.join(__dirname,'active.json'),'utf8'));
  if (!/^\d+\.\d+\.\d+-[0-9a-f]{16}$/.test(release)) throw new Error('安装记录损坏，请重新运行安装程序。');
  process.env.JIMI_OBSERVER_HOME = __dirname;
  await require(path.join(__dirname,'releases',release,'overview.cjs')).main(process.argv.slice(2));
}
launch().catch(e => {console.error(e.message); process.exitCode = 1;});
