/**
 * Mermaid diagrams of one completed chat message, rendered into a modal.
 *
 * Rendering on demand keeps the transcript path untouched: no streaming gate,
 * no layout work per token, and the mermaid bundle (~1 MB gzipped plus its
 * layout engines) is only fetched on the first click.
 */
import React, { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import { Modal } from './Modal';

// A pathological diagram would block the main thread in layout; the source is
// shown as text above this size instead.
const MAX_SOURCE = 20000;

type Result = { svg: string } | { error: string };

// Only the two calls used here; mermaid's own typings export the instance and
// its namespace union, which is not worth untangling at the call site.
type MermaidApi = {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, source: string) => Promise<{ svg: string }>;
};

let mermaidPromise: Promise<MermaidApi> | null = null;
const loadMermaid = () =>
  (mermaidPromise ??= import('mermaid').then((m) => m.default as unknown as MermaidApi));

let seq = 0;

/** Mermaid has no notion of the app palette, so hand it the current tokens. */
function themeVariables(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  const surface = v('--c-surface', '#1b1b1b');
  const border = v('--c-border', '#444');
  const text = v('--c-text', '#eee');
  const panel = v('--c-surface-2', surface);
  return {
    background: surface,
    mainBkg: panel,
    primaryColor: panel,
    primaryTextColor: text,
    primaryBorderColor: border,
    secondaryColor: v('--c-muted-bg', panel),
    tertiaryColor: surface,
    lineColor: v('--c-text-muted', text),
    textColor: text,
    nodeBorder: border,
    clusterBkg: surface,
    clusterBorder: border,
    edgeLabelBackground: surface,
    fontFamily: cs.fontFamily,
  };
}

/** Model output can carry `%%{init}%%` directives; they only change styling,
 *  but there is no reason to let message text reconfigure the renderer. */
const stripDirectives = (src: string) => src.replace(/^[ \t]*%%\{[^}]*\}%%[ \t]*$/gm, '').trim();

/** Render at the graph's own layout size instead of mermaid's width:100%.
 *  Shrinking a wide graph to the modal makes its labels unreadable; the body
 *  scrolls instead. */
const naturalSize = (svg: string) => svg.replace(/<svg([^>]*)>/, (_m, attrs: string) => {
  // mermaid's viewBox is not anchored at 0 0; its last two numbers are the size
  const box = /viewBox="([^"]*)"/.exec(attrs)?.[1].trim().split(/[\s,]+/).map(Number) ?? [];
  const size = box.length === 4 && box.every(Number.isFinite) ? ` width="${box[2]}" height="${box[3]}"` : '';
  return `<svg${attrs.replace(/[ \t]+(?:width|height|style)="[^"]*"/g, '')}${size}>`;
});

export function DiagramModal({ sources, onClose }: { sources: string[]; onClose: () => void }) {
  const [results, setResults] = useState<Result[] | null>(null);
  // Off = the graph's own size with scroll (labels stay readable), on = zoomed
  // to fit the dialog, which matters in full screen where it is the window.
  const [fit, setFit] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const mermaid = await loadMermaid();
        mermaid.initialize({
          startOnLoad: false,
          // Untrusted input: encode HTML labels and drop click handlers.
          securityLevel: 'strict',
          // Text labels instead of foreignObject, so the SVG can be sanitized
          // with DOMPurify's svg profile without losing them.
          htmlLabels: false,
          theme: 'base',
          themeVariables: themeVariables(),
        });
        const out: Result[] = [];
        for (const raw of sources) {
          const id = `mmd-${++seq}`;
          try {
            const src = stripDirectives(raw);
            if (src.length > MAX_SOURCE) throw new Error('diagram source too long');
            const { svg } = await mermaid.render(id, src);
            out.push({
              svg: naturalSize(DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } })),
            });
          } catch {
            // A failed render leaves its measuring container in the body
            document.getElementById(id)?.remove();
            document.getElementById(`d${id}`)?.remove();
            out.push({ error: raw });
          }
        }
        if (!cancelled) setResults(out);
      } catch {
        if (!cancelled) setResults(sources.map((s) => ({ error: s })));
      }
    })();
    return () => { cancelled = true; };
  }, [sources]);

  return (
    <Modal open onClose={onClose} className="modal-diagram modal-xl" fullscreen>
      <div className="modal-header">
        <h3>Diagram</h3>
        <button
          className={`btn btn-sm${fit ? '' : ' btn-ghost'}`}
          onClick={() => setFit((v) => !v)}
          aria-pressed={fit}
          title={fit ? 'Back to the diagram at 100%' : 'Zoom the diagram to fit the window'}
        >
          {fit ? 'reset zoom' : 'fit to window'}
        </button>
        <button className="modal-close" onClick={onClose} title="Close"><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
      </div>
      <div className={`modal-body diagram-body${fit ? ' is-fit' : ''}`}>
        {!results && <div className="field-hint">Rendering…</div>}
        {results?.map((r, i) => ('svg' in r
          ? <div key={i} className="diagram-svg" dangerouslySetInnerHTML={{ __html: r.svg }} />
          : (
            <div key={i} className="diagram-error">
              <div className="field-hint">Could not render this one as a graph - source:</div>
              <pre>{r.error}</pre>
            </div>
          )))}
      </div>
    </Modal>
  );
}
