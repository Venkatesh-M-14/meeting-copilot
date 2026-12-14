/**
 * Tiny, dependency-free Markdown renderer for LLM output: headings, bullets, checkboxes,
 * numbered lists, syntax-highlighted JavaScript fenced code, inline code, and bold.
 * Renders React elements only (no innerHTML).
 */
import { Fragment, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

const JS_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'break',
  'continue',
  'default',
  'new',
  'class',
  'extends',
  'super',
  'this',
  'async',
  'await',
  'try',
  'catch',
  'finally',
  'throw',
  'typeof',
  'instanceof',
  'in',
  'of',
  'import',
  'export',
  'from',
  'true',
  'false',
  'null',
  'undefined',
  'void',
  'delete',
]);

const JS_BUILTINS = new Set([
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Array',
  'Object',
  'Math',
  'Promise',
  'JSON',
  'Number',
  'String',
  'Boolean',
  'Symbol',
  'BigInt',
  'Date',
  'RegExp',
  'Error',
  'console',
  'parseInt',
  'parseFloat',
  'isNaN',
  'Infinity',
  'NaN',
]);

const JS_TOKEN_RE =
  /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b(?=\s*\()|\b[A-Za-z_$][\w$]*\b)/g;

function highlightJs(code: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  JS_TOKEN_RE.lastIndex = 0;
  while ((m = JS_TOKEN_RE.exec(code))) {
    if (m.index > last) out.push(code.slice(last, m.index));
    const tok = m[0];
    let cls = '';
    if (tok.startsWith('//') || tok.startsWith('/*')) {
      cls = 'text-zinc-500 italic';
    } else if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('`')) {
      cls = 'text-amber-300';
    } else if (/^\d/.test(tok)) {
      cls = 'text-orange-300';
    } else if (JS_KEYWORDS.has(tok)) {
      cls = 'text-violet-300 font-medium';
    } else if (JS_BUILTINS.has(tok)) {
      cls = 'text-cyan-300';
    } else if (code[m.index + tok.length] === '(' || /^\s*\(/.test(code.slice(m.index + tok.length, m.index + tok.length + 4))) {
      cls = 'text-sky-300';
    }
    out.push(cls ? <span key={i++} className={cls}>{tok}</span> : tok);
    last = m.index + tok.length;
  }
  if (last < code.length) out.push(code.slice(last));
  return out;
}

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('`'))
      out.push(
        <code key={`${keyBase}-${i++}`} className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[0.85em] text-sky-200">
          {tok.slice(1, -1)}
        </code>,
      );
    else {
      const inner = tok.slice(2, -2);
      const isLangBadge = /^(English|Tanglish):?$/i.test(inner.trim());
      out.push(
        <strong
          key={`${keyBase}-${i++}`}
          className={isLangBadge ? 'font-semibold tracking-wide text-sky-300' : 'font-semibold text-[#F9FAFB]'}
        >
          {inner}
        </strong>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const isJs = !lang || /^(js|javascript|mjs|cjs|jsx)$/i.test(lang);
  return (
    <div className="group relative my-2.5 overflow-hidden rounded-xl border border-white/12 bg-[#0A0C12]">
      <div className="flex items-center justify-between border-b border-white/8 bg-white/[0.03] px-3 py-1.5 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
        <span>{lang || 'js'}</span>
        <button
          className="no-drag flex items-center gap-1 text-zinc-400 hover:text-white"
          onClick={() => {
            void navigator.clipboard.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto px-3.5 py-2.5 font-mono text-[12px] leading-relaxed text-[#F3F4F6]">
        {isJs ? highlightJs(code) : code}
      </pre>
    </div>
  );
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i];

    const fence = line.match(/^\s*```(\S*)/);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++; // closing fence (or end of a still-streaming block)
      blocks.push(<CodeBlock key={k++} code={body.join('\n')} lang={fence[1]} />);
      continue;
    }

    const heading = line.match(/^#{1,4}\s+(.*)/);
    if (heading) {
      blocks.push(
        <div key={k++} className="mt-3 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-sky-300/90 first:mt-0">
          {inline(heading[1], `h${k}`)}
        </div>,
      );
      i++;
      continue;
    }

    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) {
        const raw = lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, '');
        const indent = /^\s{2,}/.test(lines[i]);
        const box = raw.match(/^\[( |x|X)\]\s*(.*)/);
        items.push(
          <li key={i} className={`flex gap-2 leading-relaxed ${indent ? 'ml-4' : ''}`}>
            {box ? (
              <span
                className={`mt-[5px] h-3 w-3 shrink-0 rounded-sm border ${
                  box[1] === ' ' ? 'border-zinc-500' : 'border-emerald-400 bg-emerald-400/30'
                }`}
              />
            ) : (
              <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-zinc-400" />
            )}
            <span>{inline(box ? box[2] : raw, `li${i}`)}</span>
          </li>,
        );
        i++;
      }
      blocks.push(
        <ul key={k++} className="my-1.5 space-y-1.5">
          {items}
        </ul>,
      );
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    blocks.push(
      <p key={k++} className="my-1.5 leading-relaxed">
        {inline(line, `p${k}`)}
      </p>,
    );
    i++;
  }

  return <Fragment>{blocks}</Fragment>;
}
