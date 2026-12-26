import { addExternal } from './loader.js';

/**
 * Wraps a Next.js config by hand. Only needed when Replayground says that it could not add its
 * setting by itself. Does nothing in production builds.
 */
export const withReplayground = <T extends object>(config: T): T =>
  process.env.NODE_ENV === 'production' ? config : addExternal({ ...config });
