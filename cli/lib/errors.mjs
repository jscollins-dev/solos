// A refusal or failure the user should see. code: 1 refused, 2 usage, 3 frozen, 4 push failed, 5 internal.
export class SolosError extends Error {
  constructor(message, { fix = '', code = 1 } = {}) {
    super(message);
    this.fix = fix;
    this.code = code;
  }
}
export const refuse = (message, fix = '', code = 1) => { throw new SolosError(message, { fix, code }); };
export const usage = (message, fix = '') => { throw new SolosError(message, { fix, code: 2 }); };
