import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

/**
 * Route Node's fetch through HTTP(S)_PROXY when set, honouring NO_PROXY.
 * Node's built-in fetch ignores proxy variables, and this host has no direct internet egress.
 * Call once at process start, before any network request.
 */
export function installProxyFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxy) return false;
  setGlobalDispatcher(new EnvHttpProxyAgent());
  return true;
}
