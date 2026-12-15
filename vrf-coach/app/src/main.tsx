import { createRoot } from "react-dom/client";
import App from "./App";
import { systemLang, webviewLanguages } from "./system-lang";
import "./styles.css";
// The page's language before the settings are read (P6-1d-prep review 3): the system language the first run uses;
// state.tsx switches it to the saved choice as soon as it is read.
document.documentElement.lang = systemLang(webviewLanguages());
createRoot(document.getElementById("root")!).render(<App />);
