// P6-1b: Settings → About → Privacy / Disclaimer / Third-party notices / License. The texts are the files in
// docs/public, bundled at build time (no network) and shown in the UI language through legal-text.ts (no HTML).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { useApp } from "./state";
import { LEGAL_DOCS, linkTarget, parse, type Block, type Inline, type LegalDoc } from "./legal-text";
import privacyEn from "../../docs/public/PRIVACY.en.md?raw";
import privacyZh from "../../docs/public/PRIVACY.zh-CN.md?raw";
import disclaimerEn from "../../docs/public/DISCLAIMER.en.md?raw";
import disclaimerZh from "../../docs/public/DISCLAIMER.zh-CN.md?raw";
import noticesEn from "../../docs/public/THIRD_PARTY_NOTICES.en.md?raw";
import noticesZh from "../../docs/public/THIRD_PARTY_NOTICES.zh-CN.md?raw";
import componentList from "../../docs/public/THIRD_PARTY_LIST.md?raw";
import licenseText from "../../docs/public/LICENSE?raw";
import noticeText from "../../docs/public/NOTICE?raw";

const SOURCES: Record<LegalDoc, { en: string; "zh-CN": string }> = {
  privacy: { en: privacyEn, "zh-CN": privacyZh },
  disclaimer: { en: disclaimerEn, "zh-CN": disclaimerZh },
  notices: { en: noticesEn, "zh-CN": noticesZh },
  license: { en: "", "zh-CN": "" },
};

function Inlines({ items }: { items: Inline[] }) {
  return (
    <>
      {items.map((x, i) => {
        if (x.t === "text") return x.v;
        if (x.t === "code") return <code key={i}>{x.v}</code>;
        if (x.t === "strong")
          return (
            <strong key={i}>
              <Inlines items={x.c} />
            </strong>
          );
        if (x.t === "em")
          return (
            <em key={i}>
              <Inlines items={x.c} />
            </em>
          );
        const to = linkTarget(x.href);
        const label = <Inlines items={x.c} />;
        if (to && "doc" in to)
          return (
            <Link key={i} to={`/legal/${to.doc}`}>
              {label}
            </Link>
          );
        const plain = x.c.length === 1 && x.c[0].t === "text" && x.c[0].v === x.href;
        if (to && "url" in to)
          return plain ? (
            <span key={i} className="legal-url">
              {x.href}
            </span>
          ) : (
            <span key={i}>
              {label} (<span className="legal-url">{x.href}</span>)
            </span>
          );
        return <span key={i}>{label}</span>;
      })}
    </>
  );
}

function Blocks({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.t) {
          case "h": {
            const Tag = (b.level <= 1 ? "h1" : b.level === 2 ? "h2" : b.level === 3 ? "h3" : "h4") as "h1";
            return (
              <Tag key={i}>
                <Inlines items={b.c} />
              </Tag>
            );
          }
          case "p":
            return (
              <p key={i}>
                <Inlines items={b.c} />
              </p>
            );
          case "ul":
          case "ol": {
            const Tag = b.t;
            return (
              <Tag key={i}>
                {b.items.map((item, j) => (
                  <li key={j}>
                    <Inlines items={item} />
                  </li>
                ))}
              </Tag>
            );
          }
          case "table":
            return (
              <div key={i} className="legal-table" tabIndex={0}>
                <table>
                  <thead>
                    <tr>
                      {b.head.map((c, j) => (
                        <th key={j} scope="col">
                          <Inlines items={c} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, j) => (
                      <tr key={j}>
                        {row.map((c, k) => (
                          <td key={k}>
                            <Inlines items={c} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "pre":
            return (
              <pre key={i} className="legal-pre">
                {b.v}
              </pre>
            );
          case "quote":
            return (
              <blockquote key={i}>
                <Blocks blocks={b.c} />
              </blockquote>
            );
          case "hr":
            return <hr key={i} />;
        }
      })}
    </>
  );
}

// One Markdown text as page content (also what the tests render).
export function LegalText({ md }: { md: string }) {
  return <Blocks blocks={parse(md)} />;
}

// The full third-party license texts (about 0.9 MB) load only when asked for: their own chunk, still offline.
function FullTexts() {
  const { t } = useApp();
  const [text, setText] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const loaded = useRef<HTMLPreElement>(null);
  // The button is gone once the texts are in: keyboard focus moves to the new text instead of falling to the page.
  useEffect(() => {
    if (text !== null) loaded.current?.focus({ preventScroll: false });
  }, [text]);
  if (text !== null)
    return (
      <section className="legal-full" aria-label={t("legal.full_texts")}>
        <h2>{t("legal.full_texts")}</h2>
        <pre className="legal-pre" tabIndex={0} ref={loaded}>
          {text}
        </pre>
      </section>
    );
  return (
    <p>
      <button
        className="btn"
        disabled={state === "loading"}
        onClick={() => {
          setState("loading");
          import("../../docs/public/THIRD_PARTY_LICENSES.txt?raw").then(
            (m) => setText(m.default),
            () => setState("error"),
          );
        }}
      >
        {t(state === "loading" ? "legal.full_texts_loading" : "legal.full_texts_show")}
      </button>
      {state === "error" && <span className="faint"> {t("legal.full_texts_error")}</span>}
    </p>
  );
}

function Body({ doc, lang }: { doc: LegalDoc; lang: "en" | "zh-CN" }): ReactNode {
  const { t } = useApp();
  if (doc === "license")
    return (
      <>
        <h1>{t("legal.license")}</h1>
        <p>{t("legal.license_intro")}</p>
        <h2>NOTICE</h2>
        <pre className="legal-pre" lang="en" tabIndex={0}>
          {noticeText}
        </pre>
        <h2>LICENSE</h2>
        <pre className="legal-pre" lang="en" tabIndex={0}>
          {licenseText}
        </pre>
      </>
    );
  const blocks = parse(SOURCES[doc][lang]);
  if (doc !== "notices") return <Blocks blocks={blocks} />;
  return (
    <>
      <Blocks blocks={blocks} />
      <hr />
      <Blocks blocks={parse(componentList)} />
      <FullTexts />
    </>
  );
}

export function LegalPage() {
  const { t, settings } = useApp();
  const { doc } = useParams();
  const article = useRef<HTMLElement>(null);
  const valid = LEGAL_DOCS.includes(doc as LegalDoc);
  useEffect(() => {
    // a new page starts at its top, with focus on the text for keyboard and screen-reader users
    article.current?.focus({ preventScroll: true });
    article.current?.closest(".main")?.scrollTo({ top: 0 });
  }, [doc]);
  if (!valid) return <Navigate to="/settings#about" replace />;
  const lang = settings.lang === "en" ? "en" : "zh-CN";
  return (
    <div className="legal-page" data-legal={doc}>
      <div className="legal-bar">
        <Link className="btn ghost legal-back" to="/settings#about">
          ← {t("legal.back")}
        </Link>
        <nav className="legal-tabs" aria-label={t("legal.nav")}>
          {LEGAL_DOCS.map((d) => (
            <Link key={d} to={`/legal/${d}`} aria-current={d === doc ? "page" : undefined}>
              {t(`legal.${d}`)}
            </Link>
          ))}
        </nav>
      </div>
      <article className="card legal-doc" lang={lang} tabIndex={-1} ref={article} aria-label={t(`legal.${doc}`)}>
        <Body doc={doc as LegalDoc} lang={lang} />
      </article>
    </div>
  );
}
