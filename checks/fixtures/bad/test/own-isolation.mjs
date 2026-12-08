process.env.GIT_CONFIG_NOSYSTEM = '1';
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
const more = { GIT_CONFIG_PARAMETERS: '', GIT_CONFIG_SYSTEM: '/dev/null' };
const legacy = { GIT_CONFIG: '/dev/null' };
// GIT_CONFIG_GLOBAL in a comment is not a use
const adds = { GIT_CONFIG_COUNT: '1' };
