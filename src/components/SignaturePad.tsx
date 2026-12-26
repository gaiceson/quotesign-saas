'use client';

import { useEffect, useRef, type PointerEvent } from 'react';

const WIDTH = 600;
const HEIGHT = 180;

/**
 * HTML5 canvas signature pad (mouse, touch and pen via Pointer Events). After
 * every stroke the drawing is written to a hidden form field as a PNG data URL,
 * so the surrounding form posts it without any submit-time scripting.
 */
export function SignaturePad({ name, label, clearLabel, onInkChange }: { name: string; label: string; clearLabel: string; onInkChange: (hasInk: boolean) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const drawing = useRef(false);

  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#16202e';
  }, []);

  const point = (e: PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    return [((e.clientX - rect.left) * WIDTH) / rect.width, ((e.clientY - rect.top) * HEIGHT) / rect.height];
  };

  const start = (e: PointerEvent<HTMLCanvasElement>) => {
    const ctx = e.currentTarget.getContext('2d');
    if (!ctx) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = true;
    const [x, y] = point(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
    // A tap leaves a dot.
    ctx.lineTo(x + 0.1, y + 0.1);
    ctx.stroke();
  };

  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const ctx = e.currentTarget.getContext('2d');
    if (!ctx) return;
    const [x, y] = point(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  };

  const end = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    drawing.current = false;
    if (field.current) field.current.value = e.currentTarget.toDataURL('image/png');
    onInkChange(true);
  };

  const clear = () => {
    canvas.current?.getContext('2d')?.clearRect(0, 0, WIDTH, HEIGHT);
    if (field.current) field.current.value = '';
    onInkChange(false);
  };

  return (
    <div className="sigpad">
      <canvas
        ref={canvas}
        width={WIDTH}
        height={HEIGHT}
        role="img"
        aria-label={label}
        data-testid="signature-canvas"
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
      />
      <input type="hidden" name={name} ref={field} data-testid="signature-data" />
      <button type="button" className="btn btn-ghost btn-sm" onClick={clear}>
        {clearLabel}
      </button>
    </div>
  );
}
