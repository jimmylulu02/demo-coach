// TD-2 R10c (docs/TACTICS_LEVELS.md 6): the client half of the level facts whitelist. `backend.ts` runs it on every
// `tactics_levels` payload (native command or preview dump) before anything else sees it, and the export (TD-3) must
// call it too. It walks the same schema as the engine (`engine/src/levels/schema.json`): closed objects, typed
// leaves, closed enums, bounded lists; coordinate alias keys and numeric arrays are rejected anywhere first.
// The client has no account IDs (the engine's byte scan with the match's own identities runs at write and at read);
// here every string and key with a UUID or any 8+ hex run (letters-only runs too) is rejected. Closed lists on the
// normal path (fix 2, B2; `engine/src/levels/vocab.json`, generated from pipeline/ref, the engine uses the same):
// cells and lanes are those of the payload's map (an unknown map is rejected), weapons the real weapon names, labels
// `<Red|Blue> <agent>` with a known agent (and exactly the match's labels when the caller passes them).
import schema from "../../engine/src/levels/schema.json";
import vocabulary from "../../engine/src/levels/vocab.json";
import type { TacticsLevels } from "./types";

type Node = string | Record<string, any>;
export interface LevelsVocab {
  /** The match's own agent labels (optional, stricter than the closed agent list). */
  labels?: Iterable<string>;
}
const MAPS = vocabulary.maps as Record<string, { cells: string[]; lanes: string[] }>;
const AGENTS = new Set<string>(vocabulary.agents);
const WEAPONS = new Set<string>(vocabulary.weapons);

export class LevelsRejected extends Error {
  constructor(readonly path: string, readonly why: string) {
    super(`${path}: ${why}`);
  }
}

const SHAPE = {
  label: /^(Red|Blue) [A-Za-z][A-Za-z/]{0,15}$/,
  cell: /^[A-Za-z]{1,16}\/[A-Za-z][A-Za-z ]{0,23}$/,
  lane: /^[A-Za-z]{1,16}$/,
  form: /^[0-5](-[0-5]){1,3}$/,
  lanes: /^[A-Za-z]+(-[A-Za-z]+){1,3}$/,
  weapon: /^[A-Za-z][A-Za-z ]{0,23}$/,
};
const HEX_RUN = /[0-9a-f]{8,}/i;

function reject(path: string, why: string): never {
  throw new LevelsRejected(path, why);
}

function alias(key: string) {
  return (
    schema.alias_keys.includes(key) ||
    schema.alias_prefix.some((p) => key.startsWith(p)) ||
    schema.alias_suffix.some((s) => key.endsWith(s))
  );
}

/** A UUID or any run of 8+ hex characters, letters-only too (no closed name has one: engine vocab test). */
export function accountLike(s: string) {
  return HEX_RUN.test(s);
}

function precheck(v: unknown, path: string) {
  if (typeof v === "string") {
    if (accountLike(v)) reject(path, "account-like string");
  } else if (Array.isArray(v)) {
    if (v.some((x) => typeof x === "number")) reject(path, "numeric array");
    v.forEach((x, i) => precheck(x, `${path}[${i}]`));
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (alias(k)) reject(`${path}.${k}`, "coordinate alias key");
      if (accountLike(k)) reject(`${path}.${k}`, "account-like key");
      precheck(x, `${path}.${k}`);
    }
  } else if (typeof v === "number" && !Number.isFinite(v)) reject(path, "not finite");
}

class Walker {
  private labels?: Set<string>;
  private cells: Set<string>;
  private lanes: Set<string>;
  /** `map`: the map codename the payload names (undefined only for a state without rows). */
  constructor(
    private map: string | undefined,
    vocab: LevelsVocab = {},
  ) {
    if (vocab.labels) this.labels = new Set(vocab.labels);
    const m = map !== undefined && Object.hasOwn(MAPS, map) ? MAPS[map] : undefined;
    this.cells = new Set(m?.cells ?? []);
    this.lanes = new Set(m?.lanes ?? []);
  }

  private label(v: unknown) {
    if (typeof v !== "string" || !SHAPE.label.test(v)) return false;
    if (this.labels) return this.labels.has(v);
    return AGENTS.has(v.slice(v.indexOf(" ") + 1));
  }

  leaf(type: string, v: unknown, path: string) {
    let ty = type;
    let nullable = false;
    if (ty.startsWith("enum?:")) {
      ty = "enum:" + ty.slice(6);
      nullable = true;
    } else if (ty.endsWith("?")) {
      ty = ty.slice(0, -1);
      nullable = true;
    }
    if (v === null) return nullable ? undefined : reject(path, "null");
    const int = (lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
    let ok: boolean;
    if (ty.startsWith("enum:")) ok = typeof v === "string" && ty.slice(5).split("|").includes(v);
    else
      switch (ty) {
        case "label":
          ok = this.label(v);
          break;
        case "cell":
          ok = typeof v === "string" && SHAPE.cell.test(v) && this.cells.has(v);
          break;
        case "lane":
          ok = typeof v === "string" && SHAPE.lane.test(v) && this.lanes.has(v);
          break;
        case "map":
          ok = typeof v === "string" && v === this.map && Object.hasOwn(MAPS, v);
          break;
        case "site":
          ok = v === "A" || v === "B" || v === "C";
          break;
        case "ms":
          ok = int(0, 100_000_000);
          break;
        case "n":
          ok = int(0, 9999);
          break;
        case "s":
        case "m":
          ok =
            typeof v === "number" &&
            v >= -1000 &&
            v <= 1000 &&
            Math.abs(Math.round(v * 10) - v * 10) < 1e-6;
          break;
        case "bool":
          ok = typeof v === "boolean";
          break;
        case "form":
          ok = typeof v === "string" && SHAPE.form.test(v);
          break;
        case "lanes":
          ok = typeof v === "string" && SHAPE.lanes.test(v) && v.split("-").every((l) => this.lanes.has(l));
          break;
        case "weapon":
          ok = typeof v === "string" && SHAPE.weapon.test(v) && WEAPONS.has(v);
          break;
        default:
          return reject(path, "unknown schema type");
      }
    if (!ok) reject(path, `not a ${ty}`);
  }

  node(n: Node, v: unknown, path: string): void {
    if (typeof n === "string") return this.leaf(n, v, path);
    if (typeof n.ref === "string") {
      if (v === null && n.null === true) return;
      return this.node((schema.defs as Record<string, Node>)[n.ref], v, path);
    }
    if (v === null || v === undefined) return n.null === true ? undefined : reject(path, "null");
    if (n.obj) {
      if (typeof v !== "object" || Array.isArray(v)) return reject(path, "not an object");
      const keys = Object.keys(v);
      const want = Object.keys(n.obj);
      if (keys.length !== want.length || keys.some((k) => !want.includes(k))) return reject(path, "keys");
      for (const k of want) this.node(n.obj[k], (v as Record<string, unknown>)[k], `${path}.${k}`);
      return;
    }
    if (n.list !== undefined) {
      if (!Array.isArray(v)) return reject(path, "not a list");
      if (v.length > (n.max ?? 0)) return reject(path, "list too long");
      v.forEach((x, i) => this.node(n.list, x, `${path}[${i}]`));
      return;
    }
    if (typeof n.map === "string") {
      if (typeof v !== "object" || Array.isArray(v)) return reject(path, "not a map");
      for (const [k, x] of Object.entries(v)) {
        this.leaf(n.map, k, `${path}<key>`);
        this.node(n.of, x, `${path}.${k}`);
      }
      return;
    }
    if (typeof n.tag === "string") {
      const t = (v as Record<string, unknown>)[n.tag];
      const variant = typeof t === "string" ? n.variants?.[t] : undefined;
      if (!variant) return reject(path, "tag");
      return this.node(variant, v, path);
    }
    reject(path, "bad schema node");
  }
}

/** The whole `tactics_levels` response, or `LevelsRejected` (nothing of a rejected payload is returned). Cells and
 *  lanes are checked against the names of the map the payload names (`map`, one of vocab.json's maps). */
export function validateLevels(payload: unknown, vocab?: LevelsVocab): TacticsLevels {
  precheck(payload, "$");
  const map = (payload as { map?: unknown } | null)?.map;
  new Walker(typeof map === "string" ? map : undefined, vocab).node(schema.defs.response, payload, "$");
  return payload as TacticsLevels;
}

/** One stored row (attack, defense or match) of a match on `map` (its codename, e.g. the response's `map`), e.g. for
 *  the export (TD-3). */
export function validateLevelRow(row: unknown, map: string, vocab?: LevelsVocab) {
  precheck(row, "$");
  if (!Object.hasOwn(MAPS, map)) reject("$", "unknown map");
  const side = (row as { side?: unknown } | null)?.side;
  const def = side === "attack" ? "attack_row" : side === "defense" ? "defense_row" : side === "match" ? "match_row" : null;
  if (!def) reject("$.side", "unknown side");
  new Walker(map, vocab).node((schema.defs as Record<string, Node>)[def], row, "$");
}
