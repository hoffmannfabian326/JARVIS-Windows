import { useEffect, useState } from 'react';

interface Props {
  title: string;
  description: string;
  value: string;
  platform?: string;
  registered: boolean;
  /** Der Wert wurde geändert, aber noch nicht gespeichert. */
  dirty?: boolean;
  defaultValue?: string;
  onChange: (value: string) => void;
}

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'CapsLock',
  'ContextMenu',
]);

const SIMPLE_CODES: Record<string, string> = {
  Space: 'Space',
  Enter: 'Return',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
};

const NUMPAD_CODES: Record<string, string> = {
  NumpadAdd: 'numadd',
  NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult',
  NumpadDivide: 'numdiv',
  NumpadDecimal: 'numdec',
};

const LABELS: Record<string, string> = {
  CommandOrControl: 'Strg',
  Control: 'Strg',
  Ctrl: 'Strg',
  Command: '⌘',
  Cmd: '⌘',
  Super: 'Win',
  Meta: 'Win',
  Alt: 'Alt',
  Shift: 'Shift',
  Space: 'Leertaste',
  Return: 'Enter',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Rücktaste',
  Delete: 'Entf',
  Insert: 'Einfg',
  Home: 'Pos1',
  End: 'Ende',
  PageUp: 'Bild ↑',
  PageDown: 'Bild ↓',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  numadd: 'Num +',
  numsub: 'Num −',
  nummult: 'Num *',
  numdiv: 'Num /',
  numdec: 'Num ,',
};

function labelFor(token: string): string {
  if (LABELS[token]) return LABELS[token];
  if (/^num[0-9]$/.test(token)) return `Num ${token.slice(3)}`;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(token)) return token;
  if (token.length === 1) return token.toUpperCase();
  return token;
}

/** Übersetzt einen Tastendruck in eine Electron-Accelerator-Schreibweise. */
function toAccelerator(event: KeyboardEvent, platform?: string): string | null {
  if (MODIFIER_CODES.has(event.code)) return null;

  let key: string | null = null;
  if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
  else if (/^Numpad[0-9]$/.test(event.code)) key = `num${event.code.slice(6)}`;
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(event.code)) key = event.code;
  else if (NUMPAD_CODES[event.code]) key = NUMPAD_CODES[event.code];
  else if (SIMPLE_CODES[event.code]) key = SIMPLE_CODES[event.code];
  if (!key) return null;

  // Ohne Strg, Alt oder Win würde ein einzelner Buchstabe systemweit alles
  // blockieren — solche Kombinationen lassen wir bewusst nicht zu.
  if (!event.ctrlKey && !event.altKey && !event.metaKey) return null;

  const parts: string[] = [];
  if (event.ctrlKey) parts.push('CommandOrControl');
  if (event.metaKey) parts.push(platform === 'darwin' ? 'Command' : 'Super');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

export default function HotkeyRecorder({
  title,
  description,
  value,
  platform,
  registered,
  dirty = false,
  defaultValue,
  onChange,
}: Props) {
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState('');

  useEffect(() => {
    if (!recording) return undefined;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setRecording(false);
        setHint('');
        return;
      }
      const next = toAccelerator(event, platform);
      if (!next) {
        setHint('Bitte zusätzlich Strg, Alt oder Win gedrückt halten.');
        return;
      }
      setHint('');
      setRecording(false);
      onChange(next);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onChange, platform, recording]);

  const status = dirty ? 'geändert' : registered ? 'aktiv' : 'belegt';
  const tone = dirty ? 'is-pending' : registered ? 'is-ok' : 'is-busy';
  const tokens = value.split('+').filter(Boolean);

  return (
    <div className={`hotkey-card ${recording ? 'is-recording' : ''}`}>
      <div className="hotkey-card-head">
        <strong>{title}</strong>
        <span className={`hotkey-status ${tone}`}>{status}</span>
      </div>
      <p className="hotkey-card-copy">{description}</p>

      <div className="hotkey-keys" aria-live="polite">
        {recording ? (
          <span className="hotkey-listening">Drücke jetzt die Kombination …</span>
        ) : (
          tokens.map((token, index) => (
            <span key={`${token}-${index}`} className="hotkey-token">
              {index > 0 ? <span className="hotkey-plus">+</span> : null}
              <kbd>{labelFor(token)}</kbd>
            </span>
          ))
        )}
      </div>

      <div className="hotkey-actions">
        <button
          type="button"
          className="hotkey-record"
          onClick={() => {
            setHint('');
            setRecording((current) => !current);
          }}
        >
          {recording ? 'Abbrechen (Esc)' : 'Neu belegen'}
        </button>
        {defaultValue && value !== defaultValue ? (
          <button
            type="button"
            className="hotkey-reset"
            onClick={() => {
              setHint('');
              setRecording(false);
              onChange(defaultValue);
            }}
          >
            Standard
          </button>
        ) : null}
      </div>

      {recording ? (
        <p className="hotkey-hint">Tasten einfach drücken — Jarvis erkennt die Kombination automatisch. Esc bricht ab.</p>
      ) : null}
      {hint ? <p className="hotkey-hint is-warn">{hint}</p> : null}
    </div>
  );
}
