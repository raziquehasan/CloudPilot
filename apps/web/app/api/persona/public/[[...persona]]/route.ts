import { createPublicGateway } from "@/lib/persona/public-gateway";

const gateway = createPublicGateway();

function unavailable() {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export {
  gateway as GET,
  gateway as POST,
  unavailable as HEAD,
  unavailable as PUT,
  unavailable as PATCH,
  unavailable as DELETE,
  unavailable as OPTIONS,
};
