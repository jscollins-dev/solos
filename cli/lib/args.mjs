// Minimal argv parser: positionals, --flag value, --flag=value, and boolean flags.
// `booleans` lists flags that take no value. Repeated flags collect into arrays.
export function parseArgs(argv, booleans = []) {
  const bool = new Set(['json', 'help', ...booleans]);
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      let [k, v] = a.slice(2).split(/=(.*)/s);
      if (v === undefined) {
        if (bool.has(k)) v = true;
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) v = argv[++i];
        else v = true;
      }
      if (k in out.flags) out.flags[k] = [].concat(out.flags[k], v);
      else out.flags[k] = v;
    } else out._.push(a);
  }
  return out;
}
