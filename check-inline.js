const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync('index.html', 'utf8');
const parts = html.split('<script');
const scripts = [];
for (let i = 1; i < parts.length; i++) {
  const close = parts[i].indexOf('</script>');
  const open = parts[i].indexOf('>');
  if (close >= 0 && open >= 0) scripts.push(parts[i].slice(open + 1, close));
}
for (const source of scripts) if (source.trim()) new vm.Script(source);
console.log('Inline scripts parse:', scripts.length);