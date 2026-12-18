// POL-1b: the support contact. The one source is support.json next to this file ({ "email", "form" }, strict JSON):
// Settings → Support & feedback shows it; tests check that the README "Feedback" sections and PRIVACY match it; the
// release gate (check-release-config.mjs --tag) refuses a placeholder or unusable address and the public sync
// (vrf-coach/scripts/sync-public.mjs) allows exactly this address, both through app/scripts/support-address.mjs.
// POL-1c: "email" is null while there is no feedback mailbox (user 2026-12-18): the card shows only the form, the
// public texts name no address, the gate passes and the sync allows none. Adding a mailbox later: set "email" in
// support.json and name it in the four public texts the tests check (README zh / en, PRIVACY zh / en).
import support from "./support.json";

/** The feedback mailbox, or null when there is none (then only the form is offered). */
export const SUPPORT_EMAIL: string | null = support.email;
/** The public repository's feedback form (the issue chooser; FEEDBACK_FORM.*.md is its source). */
export const FEEDBACK_FORM: string = support.form;
