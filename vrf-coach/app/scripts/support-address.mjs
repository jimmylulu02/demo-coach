// POL-1b fix 1: the support contact's one source (app/src/support.json) and the rules for its address, shared by the
// release gate (check-release-config.mjs --tag: no placeholder or unusable address ships) and the public sync's
// privacy scan (vrf-coach/scripts/sync-public.mjs: this exact address, and no other, may appear in the public tree).
// The file is strict JSON, read with JSON.parse: { "email": ..., "form": "https://..." } and nothing else, each key
// once, so no commented-out or second declaration can be read instead of the one the App imports.
// POL-1c (user 2026-12-18: no mailbox for now, players use the GitHub form): "email" is null when there is no
// feedback mailbox. That is the normal state, not an error: the App shows only the form, the gate passes and the sync
// allows no address. Adding a mailbox later is one edit here (a string) plus the four public texts support.test.ts
// names; no code change.
// POL-1c fix 1: the form is now the only channel, so the gate also requires "form" to be exactly FEEDBACK_FORM_URL
// (formProblem, Sol B1), and the file may hold no backslash escape (a key spelled with \u escapes would slip past the
// duplicate-key count, Sol S1; support.json never needs an escape).

/** The source file, relative to vrf-coach/. */
export const SUPPORT_FILE = "app/src/support.json";
/** The public repository's feedback form: its issue chooser (FEEDBACK_FORM.*.md is the form's source). */
export const FEEDBACK_FORM_URL = "https://github.com/jimmylulu02/demo-coach/issues/new/choose";

/** `{ email, form }` of support.json's text (`email` a string, or null for no mailbox), or `{ error }` saying why it
 *  cannot be used. */
export function parseSupport(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { error: `${SUPPORT_FILE} is not valid JSON` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: `${SUPPORT_FILE} is not a JSON object` };
  // no escapes: without a backslash no string can hold a quote, so each `"key":` below is a real key, written as is
  if (text.includes("\\")) return { error: `${SUPPORT_FILE} holds a backslash escape: write every key and value as plain text` };
  const keys = Object.keys(data).sort();
  if (JSON.stringify(keys) !== JSON.stringify(["email", "form"]))
    return { error: `${SUPPORT_FILE} must hold exactly the keys "email" and "form"` };
  // JSON.parse keeps the last of two equal keys; a second "email" is refused instead of read silently
  for (const k of keys)
    if ((text.match(new RegExp(`"${k}"\\s*:`, "g")) ?? []).length !== 1) return { error: `${SUPPORT_FILE} names "${k}" more than once` };
  if ((data.email !== null && typeof data.email !== "string") || typeof data.form !== "string")
    return { error: `${SUPPORT_FILE}: "email" must be a string or null (no mailbox) and "form" a string` };
  return { email: data.email, form: data.form };
}

// An address the App can show and the sync's scanner sees whole: a dot-atom local part of letters, digits and
// `_ % + -` (no leading, trailing or doubled dot, at most 64), a host name of LDH labels (1 to 63 each, no leading or
// trailing hyphen) and a letter-only top-level label, at most 254 in all.
const LOCAL = /^[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
/** Why `mail` is not a usable address, or null. */
export function addressProblem(mail) {
  if (typeof mail !== "string" || mail.length > 254) return "not an e-mail address";
  const at = mail.split("@");
  if (at.length !== 2) return "not an e-mail address";
  const [local, domain] = at;
  if (!local || local.length > 64 || !LOCAL.test(local)) return "not an e-mail address (local part)";
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || !/^[A-Za-z]{2,63}$/.test(labels.at(-1)))
    return "not an e-mail address (domain)";
  return null;
}

// Reserved and special-use names that never receive mail (RFC 2606, 6761, 6762, 7686, 8375, 9476; ".internal"):
// example.com / .org / .net and the top-level names below.
const RESERVED_TLD = new Set(["example", "invalid", "test", "localhost", "local", "internal", "onion", "alt"]);
/** True when `domain` is a reserved or special-use name (case ignored). */
export function reservedDomain(domain) {
  const d = String(domain).toLowerCase().replace(/\.$/, "");
  const labels = d.split(".");
  return RESERVED_TLD.has(labels.at(-1)) || /(^|\.)example\.(com|org|net)$/.test(d) || /(^|\.)home\.arpa$/.test(d);
}

/** Why `form` cannot ship as the feedback form's link (anything but FEEDBACK_FORM_URL, exactly), or null. */
export function formProblem(form) {
  return form === FEEDBACK_FORM_URL ? null : `not the public repository's feedback form (${FEEDBACK_FORM_URL})`;
}

/** Why `mail` cannot ship as the support address (unusable, or a placeholder on a reserved domain), or null. */
export function supportProblem(mail) {
  return addressProblem(mail) ?? (reservedDomain(mail.split("@")[1]) ? "a placeholder on a reserved domain" : null);
}
