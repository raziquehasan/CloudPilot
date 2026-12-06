export async function discoverPersonaAgent(baseUrl: string, signal: AbortSignal): Promise<string | null> {
  const response = await fetch(baseUrl + "/agents", {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    credentials: "same-origin", cache: "no-store", redirect: "error",
  });
  if (!response.ok) return null;
  const result = await response.json();
  const id = result?.items?.[0]?.id;
  return Array.isArray(result?.items) && result.items.length === 1 && typeof id === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) ? id : null;
}
