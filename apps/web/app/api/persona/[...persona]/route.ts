import { createAssistantGatewayHandler } from "@/lib/assistant-gateway";

const defaultAssistantHandler = createAssistantGatewayHandler();
export { defaultAssistantHandler as GET, defaultAssistantHandler as POST, defaultAssistantHandler as PATCH, defaultAssistantHandler as DELETE };
