const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
const blocks = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)];
if (!blocks.length) throw new Error('Nenhum bloco JavaScript encontrado em index.html');
blocks.forEach((match, index) => new vm.Script(match[1], { filename: 'index.html:inline-script-' + (index + 1) }));
console.log('JavaScript inline do index.html: sintaxe válida (' + blocks.length + ' bloco(s)).');
