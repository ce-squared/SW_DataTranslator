import { build } from 'esbuild'; import fs from 'fs';
const r = await build({ entryPoints: ['src/main.js'], bundle: true, minify: true, format: 'iife', write: false, target: 'es2020', platform: 'browser', loader: { '.wasm': 'binary', '.png': 'dataurl' }, legalComments: 'none' });
const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = fs.readFileSync('src/index.html', 'utf8').replace('/*BUNDLE*/', () => js);
fs.mkdirSync('dist/data', { recursive: true }); fs.writeFileSync('dist/index.html', html);
console.log('index.html', (html.length / 1024).toFixed(0), 'KB');
