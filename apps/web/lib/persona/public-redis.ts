import Redis from "ioredis";

let connection: { url: string; client: Redis } | undefined;

export async function publicRedis(url: string) {
  if (connection?.url !== url) {
    connection?.client.disconnect();
    const client = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 2000,
      commandTimeout: 2000,
      retryStrategy: attempt => Math.min(attempt * 250, 3000),
    });
    client.on("error", () => {});
    connection = { url, client };
  }
  const { client } = connection;
  if (client.status === "wait") await client.connect();
  if (client.status !== "ready") throw new Error("Public chat storage unavailable");
  return client;
}
