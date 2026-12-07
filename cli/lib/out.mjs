// Output: human lines by default, one JSON object with --json. Every success ends with Next:.

// A reader that stops early (`solos ... | head -1`) closes the pipe. The command's work is already done by the
// time it writes, so exit quietly rather than crash with an EPIPE stack trace, keeping any failure a command
// already set (solos check and solos doctor set process.exitCode = 1).
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => { if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0); throw err; });
}

// Hooks and the debug stack are not command output, but they still write here so a closed pipe
// is the same quiet EPIPE as everywhere else. checks/rules.mjs allows these calls only in this file.
export const writeStdout = text => { process.stdout.write(text); };
export const writeStderr = text => { process.stderr.write(text); };
export class Out {
  constructor(json = false) { this.json = json; this.lines = []; this.data = {}; this.nextSteps = []; }
  line(s = '') { this.lines.push(s); return this; }
  set(k, v) { this.data[k] = v; return this; }
  next(...steps) { this.nextSteps.push(...steps.filter(Boolean)); return this; }
  done() {
    if (this.json) {
      writeStdout(JSON.stringify({ ok: true, ...this.data, next: this.nextSteps }) + '\n');
      return;
    }
    const body = this.lines.join('\n');
    if (body) writeStdout(body + '\n');
    if (this.nextSteps.length) writeStdout('\nNext:\n' + this.nextSteps.map(s => '  - ' + s).join('\n') + '\n');
  }
  fail(err) {
    if (this.json) {
      writeStdout(JSON.stringify({ ok: false, ...(err.data || {}), error: err.message, fix: err.fix || '', code: err.code || 5 }) + '\n');
    } else {
      writeStderr(`Refused: ${err.message}\n` + (err.fix ? `Fix: ${err.fix}\n` : ''));
    }
  }
}
