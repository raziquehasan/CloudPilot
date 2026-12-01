import { env } from "../config/env.js";
import { createAwsInventory } from "./inventory.js";

// Internal only. Workspace authentication does not authorize account inventory.
export const awsInventory = createAwsInventory({
  enabled: env.AWS_INVENTORY_ENABLED,
  region: env.AWS_INVENTORY_REGION,
});
