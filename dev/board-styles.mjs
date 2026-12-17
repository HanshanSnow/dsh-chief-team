// Reuse the V1 responsive layout without loading its demo, renderer or global document styles.
import { readFileSync } from 'node:fs';
const read = (path, encoding = 'utf8') =>
  readFileSync(new URL('../board-v1/' + path, import.meta.url), encoding);
export function boardStyles() {
  const tokens = readFileSync(new URL('../src/client/theme.css', import.meta.url), 'utf8');
  const base = read('src/board.css');
  const top = base.indexOf(':root');
  const font = base
    .slice(0, top)
    .replace('./assets/Saira.ttf', 'data:font/ttf;base64,' + read('assets/Saira.ttf', 'base64'))
    .replaceAll('Saira', 'ChiefTeamSaira');
  const local = (tokens + '\n' + base.slice(top))
    .replaceAll(':root', ':scope')
    .replaceAll('body.ef', ':scope.ef')
    .replaceAll('Saira', 'ChiefTeamSaira')
    .replaceAll('position: fixed', 'position: absolute')
    .replaceAll('rise', 'chief-team-rise');
  const fixes = readFileSync(new URL('../src/client/board.css', import.meta.url), 'utf8');
  return `${font}\n@scope (.ct-board) {\n${local}\n${fixes}\n}`;
}
