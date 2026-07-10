import { runInteractiveAuthFlow } from "./auth.js";

runInteractiveAuthFlow().catch((err) => {
  console.error("Authorization failed:", err);
  process.exit(1);
});
