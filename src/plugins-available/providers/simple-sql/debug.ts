// Prints credentials, codes and form bodies from the auth routes.
// Only when DEBUG_AUTH=true; off by default.
const enabled = process.env.DEBUG_AUTH === 'true';

export const debugAuth = (...args: unknown[]): void => {
    if (enabled) console.log(...args);
};
