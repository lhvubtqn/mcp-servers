import { runInteractiveAuthFlow } from "./auth.js";

runInteractiveAuthFlow().catch((error: unknown) => {
  console.error("Authorization failed:", error);
  process.exit(1);
});
