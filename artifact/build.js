// artifact/page.html に style.css・js/analysis.js・app.js を埋め込み、公開用の 1 ファイルを作る
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const read = (p) => fs.readFileSync(path.join(dir, p), 'utf8');
// <script> 内に置くので "</script" を含まないことを確認する
const guard = (name, s) => { if (/<\/script/i.test(s)) throw new Error(name + ' contains </script'); return s; };
const html = read('page.html')
  .replace('/*@style*/', () => read('style.css'))
  .replace('/*@analysis*/', () => guard('analysis.js', read('../js/analysis.js')))
  .replace('/*@app*/', () => guard('app.js', read('app.js')));
fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
fs.writeFileSync(path.join(dir, 'dist', 'maintenance-log.html'), html);
console.log('wrote dist/maintenance-log.html', html.length, 'bytes');
