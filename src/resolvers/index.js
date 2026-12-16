import Resolver from '@forge/resolver';

// CalibTrace does all of its work in the frontend with requestJira (as the
// signed-in user), so the backend has no work to do. Forge still expects a
// resolver for this module, so we keep one tiny definition.
const resolver = new Resolver();

resolver.define('ping', () => 'ok');

export const handler = resolver.getDefinitions();
