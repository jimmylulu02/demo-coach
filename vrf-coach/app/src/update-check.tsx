// P6-1a: Settings → About → "Check for updates" (the user's decision of 2026-12-13). The app never checks by itself:
// this button is the only way a check starts (tests/update-check.test.ts). A check is one request to GitHub; a new
// version is downloaded and installed only after "Install and restart", and the native side refuses while a native
// task (an import, an export, an AI request, a settings or key change) is running, because the Windows installer
// closes the app.
import { useState } from "react";
import { useApp } from "./state";
import { Button } from "./components";
import {
  checkForUpdate,
  installUpdate,
  updateCheckAvailable,
  type UpdateOutcome,
} from "./backend";

type Offer = Extract<UpdateOutcome, { status: "available" }>;
type View =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "current"; version: string }
  | { state: "available"; offer: Offer }
  | { state: "installing"; offer: Offer }
  | { state: "error"; code: string; offer?: Offer };

const CODES = new Set([
  "offline",
  "unavailable",
  "invalid",
  "platform",
  "signature",
  "unconfigured",
  "busy",
  "running",
  "stale",
  "timeout",
  "failed",
]);
function errorCode(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const code = raw.startsWith("update.error.") ? raw.slice(13) : "";
  return `update.error.${CODES.has(code) ? code : "failed"}`;
}

export function UpdateCheck() {
  const { t } = useApp();
  const [view, setView] = useState<View>({ state: "idle" });
  const available = updateCheckAvailable();

  async function check() {
    setView({ state: "checking" });
    try {
      const outcome = await checkForUpdate();
      setView(
        outcome.status === "available"
          ? { state: "available", offer: outcome }
          : { state: "current", version: outcome.version },
      );
    } catch (e) {
      setView({ state: "error", code: errorCode(e) });
    }
  }
  async function install(offer: Offer) {
    setView({ state: "installing", offer });
    try {
      // On Windows the app closes here and the installer starts the new version.
      await installUpdate(offer.version);
    } catch (e) {
      const code = errorCode(e);
      // The native side keeps the offer after every failed install but a bad signature (refused while something runs,
      // a stalled or failed download, an installer Windows would not start), so "Install and restart" works again;
      // after a bad signature or a stale offer the player checks again.
      const kept = code !== "update.error.signature" && code !== "update.error.stale";
      setView({ state: "error", code, offer: kept ? offer : undefined });
    }
  }

  const offer =
    view.state === "available" || view.state === "installing"
      ? view.offer
      : view.state === "error"
        ? view.offer
        : undefined;
  const installing = view.state === "installing";
  return (
    <div className="update-check">
      {!offer && (
        <div className="ctl">
          <Button
            disabled={!available || view.state === "checking"}
            onClick={() => void check()}
          >
            {t("update.check")}
          </Button>
        </div>
      )}
      {view.state === "checking" && <p role="status">{t("update.checking")}</p>}
      {view.state === "current" && (
        <p role="status">{t("update.current", { v: view.version })}</p>
      )}
      {offer && (
        <div className="update-offer">
          <p>
            <strong>
              {t("update.available", { v: offer.version, current: offer.current })}
            </strong>
          </p>
          {offer.notes && (
            <>
              <p className="label">{t("update.notes")}</p>
              <p className="update-notes">{offer.notes}</p>
            </>
          )}
          <div className="ctl">
            <Button primary disabled={installing} onClick={() => void install(offer)}>
              {t("update.install")}
            </Button>
            <Button disabled={installing} onClick={() => setView({ state: "idle" })}>
              {t("update.later")}
            </Button>
          </div>
        </div>
      )}
      {installing && <p role="status">{t("update.installing")}</p>}
      {view.state === "error" && (
        <p role="alert" className="update-error">
          {t(view.code)}
        </p>
      )}
      <small className="faint">{t(available ? "update.privacy" : "update.preview")}</small>
    </div>
  );
}
