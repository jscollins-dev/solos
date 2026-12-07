// A test adds config of its own through GIT_CONFIG_COUNT and its keys; that is not a second isolation.
export const signed = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true' };
