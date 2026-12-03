import CssBaseline from "@mui/material/CssBaseline";
import { ThemeProvider } from "@mui/material/styles";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { theme } from "./theme";

/** Mounts a page's root component into its #root element, inside the shared theme. */
export const renderApp = (app: React.ReactElement, pageName: string): void => {
  const container = document.getElementById("root");

  if (!container) {
    throw new Error(`${pageName} is missing its #root element`);
  }

  createRoot(container).render(
    <StrictMode>
      <ThemeProvider theme={theme} defaultMode="system">
        <CssBaseline />
        {app}
      </ThemeProvider>
    </StrictMode>,
  );
};
