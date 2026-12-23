import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Check } from 'lucide-react';
import './phonation.css';
import {
  PHONATION_COPY,
  PHONATION_DEFAULT_THEME,
  PHONATION_LANGS,
  PHONATION_THEMES,
  PHONATION_VIDEO_URL,
  type PhonationLang,
  type PhonationTheme,
} from './config';

// ── Device storage (fails quietly in private mode) ──────────
const LANGUAGE_KEY = 'birdsong-phonation-lang';
const TRACKER_KEY = 'birdsong-phonation-tracker';
const THEME_KEY = 'roadmap-skin';

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string): boolean {
  try { localStorage.setItem(key, value); return true; } catch { return false; }
}

interface WeekLog {
  id: string;
  week: string;
  date: string;
  hold: number;
  note: string;
}

function loadLogs(): WeekLog[] {
  const raw = read(TRACKER_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x) => x && typeof x.hold === 'number');
  } catch {
    return [];
  }
}

// ── Four-layer icons: belly/ribs, folds, head, straw ────────
const LayerIcon: React.FC<{ index: number }> = ({ index }) => {
  const common = { width: 34, height: 34, viewBox: '0 0 34 34', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  if (index === 0) {
    // Ribs and low belly
    return (
      <svg {...common} aria-hidden="true">
        <path d="M17 5v24" />
        <path d="M17 9c-5 0-8 2-8 5s3 4 8 4" />
        <path d="M17 9c5 0 8 2 8 5s-3 4-8 4" />
        <path d="M9 20c2 4 5 6 8 6s6-2 8-6" />
      </svg>
    );
  }
  if (index === 1) {
    // Vocal folds closing gently
    return (
      <svg {...common} aria-hidden="true">
        <path d="M5 8c6 4 8 7 12 9" />
        <path d="M29 8c-6 4-8 7-12 9" />
        <path d="M17 17c-4 2-6 5-12 9" />
        <path d="M17 17c4 2 6 5 12 9" />
      </svg>
    );
  }
  if (index === 2) {
    // Mouth and head with buzz up front
    return (
      <svg {...common} aria-hidden="true">
        <circle cx="17" cy="17" r="10" />
        <path d="M12 21c2 2 8 2 10 0" />
        <path d="M22 11c2 1 3 3 3 5" />
        <circle cx="27" cy="14" r="1" fill="currentColor" stroke="none" />
        <circle cx="29" cy="17" r="1" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  // Straw in water with bubbles
  return (
    <svg {...common} aria-hidden="true">
    <path d="M8 13h18l-2 13H10L8 13Z" />
      <path d="M19 13V4" />
      <circle cx="12" cy="18" r="1.4" />
      <circle cx="15" cy="22" r="1.1" />
      <circle cx="14" cy="16" r="1" />
      <path d="M6 26h22" />
    </svg>
  );
};

export function Phonation() {
  const [lang, setLang] = useState<PhonationLang>(() => {
    const stored = read(LANGUAGE_KEY);
    return PHONATION_LANGS.some((l) => l.id === stored) ? (stored as PhonationLang) : 'en';
  });
  const [theme, setTheme] = useState<PhonationTheme>(() => {
    const stored = read(THEME_KEY);
    return PHONATION_THEMES.includes(stored as PhonationTheme)
      ? (stored as PhonationTheme)
      : PHONATION_DEFAULT_THEME;
  });
  const [logs, setLogs] = useState<WeekLog[]>(() => loadLogs());
  const [week, setWeek] = useState('');
  const [date, setDate] = useState('');
  const [hold, setHold] = useState('');
  const [note, setNote] = useState('');
  const [saveError, setSaveError] = useState(false);

  // Follow the theme the visitor chose in The Roadmap, if any.
  useEffect(() => {
    const stored = read(THEME_KEY);
    if (PHONATION_THEMES.includes(stored as PhonationTheme)) {
      setTheme(stored as PhonationTheme);
    }
  }, []);

  const t = PHONATION_COPY[lang];

  const bestHold = useMemo(
    () => (logs.length ? Math.max(...logs.map((l) => l.hold)) : 0),
    [logs],
  );

  const pickLang = (next: PhonationLang) => {
    setLang(next);
    write(LANGUAGE_KEY, next);
  };

  const persist = (next: WeekLog[]) => {
    setLogs(next);
    setSaveError(!write(TRACKER_KEY, JSON.stringify(next)));
  };

  const addWeek = (e: React.FormEvent) => {
    e.preventDefault();
    const seconds = Number(hold);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const next: WeekLog[] = [
      ...logs,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        week: week.trim() || String(logs.length + 1),
        date,
        hold: Math.round(seconds * 10) / 10,
        note: note.trim(),
      },
    ];
    persist(next);
    setWeek('');
    setDate('');
    setHold('');
    setNote('');
  };

  const removeWeek = (id: string) => {
    persist(logs.filter((l) => l.id !== id));
  };

  return (
    <section
      className="birdsong-section bs-phonation"
      data-phonation-theme={theme}
      id="straw-phonation"
    >
      <div className="birdsong-container">
        {/* Language picker — built-in translation for this section */}
        <div className="bs-ph-lang" role="group" aria-label="Language">
          {PHONATION_LANGS.map((l) => (
            <button
              key={l.id}
              type="button"
              onClick={() => pickLang(l.id)}
              className={`bs-ph-lang-btn${lang === l.id ? ' is-active' : ''}`}
              aria-pressed={lang === l.id}
            >
              {l.label}
            </button>
          ))}
        </div>

        <p className="birdsong-section-eyebrow">{t.eyebrow}</p>
        <h2 className="birdsong-section-title">{t.title}</h2>
        <p className="birdsong-section-body">{t.intro}</p>

        {/* WHERE TO SING FROM + BUBBLES */}
        <div className="bs-ph-grid">
          <article className="bs-ph-card bs-ph-card-wide">
            <h3 className="bs-ph-card-title">{t.where.title}</h3>
            <ul className="bs-ph-list">
              {t.where.items.map((item, i) => (
                <li key={i}>
                  <span className="bs-ph-tick"><Check size={13} strokeWidth={2.5} /></span>
                  {item}
                </li>
              ))}
            </ul>
          </article>
          <article className="bs-ph-card bs-ph-card-glass">
            <h3 className="bs-ph-card-title">{t.bubbles.title}</h3>
            <p className="bs-ph-card-body">{t.bubbles.body}</p>
          </article>
        </div>

        {/* FOUR-LAYER DIAGRAM */}
        <div className="bs-ph-block">
          <h3 className="bs-ph-block-title">{t.diagram.title}</h3>
          <div className="bs-ph-diagram" role="list">
            {t.diagram.layers.map((layer, i) => (
              <React.Fragment key={i}>
                <div className="bs-ph-layer" role="listitem">
                  <div className="bs-ph-layer-num">{i + 1}</div>
                  <div className="bs-ph-layer-icon"><LayerIcon index={i} /></div>
                  <div className="bs-ph-layer-text">
                    <div className="bs-ph-layer-name">{layer.name}</div>
                    <div className="bs-ph-layer-note">{layer.note}</div>
                  </div>
                </div>
                {i < t.diagram.layers.length - 1 && <div className="bs-ph-layer-connector" aria-hidden="true" />}
              </React.Fragment>
            ))}
          </div>
        </div>

        {/* DRILL */}
        <div className="bs-ph-block">
          <h3 className="bs-ph-block-title">{t.drill.title}</h3>
          <ol className="bs-ph-steps">
            {t.drill.steps.map((step, i) => (
              <li key={i} className="bs-ph-step">
                <span className="bs-ph-step-num">{i + 1}</span>
                <span>{step}</span>
              </li>
            ))}
          </ol>
          <a
            href={PHONATION_VIDEO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="bs-ph-video"
          >
            {t.video} <ArrowUpRight size={16} />
          </a>
        </div>

        {/* STUDENT TRACKER */}
        <div className="bs-ph-block bs-ph-tracker">
          <h3 className="bs-ph-block-title">{t.tracker.title}</h3>
          <p className="bs-ph-card-body">{t.tracker.body}</p>

          <form className="bs-ph-form" onSubmit={addWeek}>
            <label className="bs-ph-field">
              <span>{t.tracker.week}</span>
              <input
                type="number"
                min="1"
                inputMode="numeric"
                value={week}
                onChange={(e) => setWeek(e.target.value)}
                placeholder={String(logs.length + 1)}
              />
            </label>
            <label className="bs-ph-field">
              <span>{t.tracker.date}</span>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
            <label className="bs-ph-field">
              <span>{t.tracker.hold}</span>
              <input
                type="number"
                min="0"
                step="0.1"
                inputMode="decimal"
                required
                value={hold}
                onChange={(e) => setHold(e.target.value)}
                placeholder="10"
              />
            </label>
            <label className="bs-ph-field bs-ph-field-note">
              <span>{t.tracker.note}</span>
              <input type="text" value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <button type="submit" className="bs-ph-add">{t.tracker.add}</button>
          </form>

          {saveError && <p className="bs-ph-error" role="alert">{t.tracker.saveError}</p>}

          {logs.length === 0 ? (
            <p className="bs-ph-empty">{t.tracker.empty}</p>
          ) : (
            <>
              <div className="bs-ph-best">
                {t.tracker.best}: <strong>{bestHold}s</strong>
              </div>
              <ul className="bs-ph-log-list">
                {logs.map((l) => (
                  <li key={l.id} className="bs-ph-log-row">
                    <span className="bs-ph-log-week">{t.tracker.week} {l.week}</span>
                    <span className="bs-ph-log-date">{l.date || '—'}</span>
                    <span className="bs-ph-log-hold">{l.hold}s</span>
                    {l.note && <span className="bs-ph-log-note">{l.note}</span>}
                    <button
                      type="button"
                      className="bs-ph-log-remove"
                      onClick={() => removeWeek(l.id)}
                    >
                      {t.tracker.remove}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
