import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { legalPath } from "./legal-path";
import { createAppQueryClient } from "./query-client";
import "./index.css";

const queryClient = createAppQueryClient();

const legal = legalPath(location.pathname);
if (legal) {
  location.replace(legal + location.search + location.hash);
} else {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
}
