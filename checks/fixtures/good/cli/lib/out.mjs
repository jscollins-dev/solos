// The one file that may write to the terminal.
export const writeStdout = text => { process.stdout.write(text); };
console.error('allowed here');
