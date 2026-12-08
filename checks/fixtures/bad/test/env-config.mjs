process.env.GIT_CONFIG_COUNT = '1';
process.env['GIT_CONFIG_KEY_0'] = 'commit.gpgsign';
Object.assign(process.env, { GIT_CONFIG_VALUE_0: 'true' });
delete process.env.GIT_CONFIG_COUNT;
const call = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
// process.env.GIT_CONFIG_COUNT in a comment is not a use
