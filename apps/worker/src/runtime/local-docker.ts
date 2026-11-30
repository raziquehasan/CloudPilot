/** On Linux, both executors must use the same local, firewall-protected daemon. */
export function pinLocalDockerEnvironment(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "linux") return;

  for (const key of Object.keys(environment)) {
    if (/^DOCKER_(HOST|CONTEXT|TLS|TLS_VERIFY|CERT_PATH)$/i.test(key)) {
      delete environment[key];
    }
  }
  environment.DOCKER_HOST = "unix:///var/run/docker.sock";
}
