const fs = require('fs');
const path = require('path');

const source = path.resolve(__dirname, '../../../src/app/components/keyboard/soundfont-catalog.config.ts');
const output = path.resolve(__dirname, '../app/src/main/assets/soundfont-catalog.json');
const soundFontsRoot = path.resolve(process.env.SAMNAT_SOUNDFONTS_DIR || path.resolve(__dirname, '../../soundfonts'));
const text = fs.readFileSync(source, 'utf8');
const entry = /nome:\s*"([^"]+)"\s*,\s*arquivo:\s*soundfontUrl\("([^"]+)"\)\s*,\s*categoria:\s*"([^"]+)"/g;
const catalog = [...text.matchAll(entry)].map((match) => ({
  name: match[1],
  file: match[2],
  category: match[3]
}));
if (!fs.existsSync(soundFontsRoot)) {
  throw new Error(`Pasta compartilhada de SoundFonts não encontrada: ${soundFontsRoot}`);
}
const missing = catalog.filter(({ file }) => {
  try {
    return !fs.statSync(path.join(soundFontsRoot, file)).isFile();
  } catch {
    return true;
  }
});
if (missing.length) {
  throw new Error(`SoundFonts do catálogo ausentes em ${soundFontsRoot}:\n${missing.map(({ file }) => file).join('\n')}`);
}
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, `${JSON.stringify(catalog, null, 2)}\n`);
process.stdout.write(`Catálogo Android atualizado: ${catalog.length} SoundFonts validados em ${soundFontsRoot}\n`);
