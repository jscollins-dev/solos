// solos space list: the connected spaces, their job prefixes and whether they are checked out here.
import { spacesWithPrefixes } from '../lib/spaces.mjs';

export const meta = { name: 'space list', summary: 'Lists connected spaces: name, job prefix, checked out here or not.', usage: 'solos space list', freezeCheck: false };

export async function run(ctx) {
  const list = spacesWithPrefixes(ctx.config);
  ctx.out.set('spaces', list);
  if (!list.length) ctx.out.line('No spaces yet.');
  for (const s of list) ctx.out.line(`${s.name.padEnd(14)} ${(s.prefix || '?').padEnd(4)} ${s.checkedOut ? s.path : 'not checked out here'}`);
  ctx.out.next('solos jobs <space> to list its jobs', 'solos space new <name> --prefix <letters> --areas a,b to add one');
}
