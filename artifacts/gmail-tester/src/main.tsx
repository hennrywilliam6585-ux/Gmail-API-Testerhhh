import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { setAuthTokenGetter } from "@workspace/api-client-react";

// Inject the app JWT into every React Query API call automatically.
setAuthTokenGetter(() => localStorage.getItem("app_token"));

createRoot(document.getElementById("root")!).render(<App />);
