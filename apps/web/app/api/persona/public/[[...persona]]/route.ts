// Reserve the public namespace until a separately approved guest gateway is ready.
function unavailable(): Response {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export {
  unavailable as GET,
  unavailable as HEAD,
  unavailable as POST,
  unavailable as PUT,
  unavailable as PATCH,
  unavailable as DELETE,
  unavailable as OPTIONS,
};
