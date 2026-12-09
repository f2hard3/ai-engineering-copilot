import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/bugs": {
        target: "http://localhost:3000",
        changeOrigin: true,
      },
      "/approvals": {
        target: "http://localhost:3000",
        changeOrigin: true,
      },
      "/demo": {
        target: "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
});
