/** Only the managed OpenClaw CLI needs the Gateway credentials. */
export function childEnvironment(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...parent };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENCLAW_GATEWAY_(?:PASSWORD|TOKEN)|AIMONITOR_(?:(?:REPLY|INGEST)_TOKEN|APPRISE_URLS))$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}
