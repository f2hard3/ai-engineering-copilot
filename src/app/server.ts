import { createAppServer } from "./create-server.js";
import { logInfo } from "../lib/logger.js";

const server = createAppServer();
const port = Number(process.env.PORT || 3000);

server.listen(port, () => {
  logInfo("Server started", {
    port,
    environment: process.env.NODE_ENV || "development",
  });
});
