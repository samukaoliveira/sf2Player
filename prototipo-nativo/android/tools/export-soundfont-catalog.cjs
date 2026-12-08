const fs = require('fs');
const path = require('path');

const source = path.resolve(__dirname, '../../../src/app/components/keyboard/soundfont-catalog.config.ts');
const output = path.resolve(__dirname, '../app/src/main/assets/soundfont-catalog.json');
const text = fs.readFileSync(source, 'utf8');
const entry = /nome:\s*"([^"]+)"\s*,\s*arquivo:\s*soundfontUrl\("([^"]+)"\)\s*,\s*categoria:\s*"([^"]+)"/g;
const catalog = [...text.matchAll(entry)].map((match) => ({
  name: match[1],
  file: match[2],
  category: match[3]
}));
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, `${JSON.stringify(catalog, null, 2)}\n`);
process.stdout.write(`Catálogo Android atualizado: ${catalog.length} SoundFonts\n`);
