'use strict';

// Concatenates modular CSS files from static/css/src/*.css into static/css/chat.css.
// Usage:
//   node scripts/build_chat_css.js          # rebuild static/css/chat.css
//   node scripts/build_chat_css.js --check  # verify static/css/chat.css matches src

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'static', 'css', 'src');
const OUT_FILE = path.join(ROOT, 'static', 'css', 'chat.css');

function countBraces(css) {
  // Strip block comments and quoted strings before counting braces.
  const stripped = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === '{') depth += 1;
    else if (stripped[i] === '}') depth -= 1;
  }
  return depth;
}

function build() {
  const files = fs.readdirSync(SRC_DIR)
    .filter((name) => name.endsWith('.css'))
    .sort();

  if (!files.length) {
    throw new Error('No CSS source files found in ' + SRC_DIR);
  }

  const parts = [
    '/* Auto-built from static/css/src/*.css — edit files in static/css/src/ and run `npm run build:chat-css` */\n',
  ];

  for (const file of files) {
    const full = path.join(SRC_DIR, file);
    const content = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    const balance = countBraces(content);
    if (balance !== 0) {
      throw new Error(`Unbalanced braces (depth=${balance}) in static/css/src/${file}`);
    }
    parts.push(`/* >>> src/${file} */\n${content.trimEnd()}\n`);
  }

  return parts.join('\n');
}

const output = build();
const checkOnly = process.argv.includes('--check');

if (checkOnly) {
  const existing = fs.existsSync(OUT_FILE)
    ? fs.readFileSync(OUT_FILE, 'utf8').replace(/\r\n/g, '\n')
    : '';
  if (existing !== output) {
    console.error('static/css/chat.css is out of sync with static/css/src/*.css. Run `npm run build:chat-css`.');
    process.exit(1);
  }
  console.log('static/css/chat.css is up to date with static/css/src/*.css');
} else {
  fs.writeFileSync(OUT_FILE, output, 'utf8');
  console.log(`Built static/css/chat.css (${output.split('\n').length} lines) from static/css/src/`);
}
