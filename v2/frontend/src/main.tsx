import React from "react";
import ReactDOM from "react-dom/client";
import { RegistryProvider } from "./components/TaskAttribution";
import App from "./App";
import { ThemeProvider } from "./theme";
import "@fontsource-variable/inter";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider>
      <RegistryProvider><App /></RegistryProvider>
    </ThemeProvider>
  </React.StrictMode>
);
