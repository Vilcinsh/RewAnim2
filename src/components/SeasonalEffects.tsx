'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { activeSeason, useSeasonalOn, SEASONAL_EVENT, type Season } from '@/lib/seasonal';
import { fancyMotionAllowed, useLite } from '@/lib/lite';

/** Drawing is capped to this — plenty for drifting snow, light on the CPU. */
const FRAME_MS = 33;

type Flake = { x: number; y: number; r: number; vy: number; drift: number; phase: number; a: number };
type Spark = { x: number; y: number; vx: number; vy: number; life: number; hue: number };

/**
 * One full-page canvas behind nothing and over everything, never catching a
 * click: snow in December, fireworks (plus snow) over New Year. Off on the
 * watch page (it would sit on the video), in lite mode, with reduced motion,
 * in a hidden tab, and when switched off in the profile.
 */
export default function SeasonalEffects() {
  const pathname = usePathname();
  const on = useSeasonalOn();
  const lite = useLite();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [season, setSeason] = useState<Season | null>(null);

  // Read after mount: depends on the clock, the URL and storage.
  useEffect(() => {
    const read = () => setSeason(fancyMotionAllowed() ? activeSeason() : null);
    const id = setTimeout(read, 0);
    window.addEventListener(SEASONAL_EVENT, read); // test panel / profile switch
    return () => { clearTimeout(id); window.removeEventListener(SEASONAL_EVENT, read); };
  }, [lite, pathname]);

  const active = on && !lite && !!season && !pathname.startsWith('/watch');

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!active || !canvas || !ctx) return;

    let w = 0, h = 0;
    let flakes: Flake[] = [];
    let sparks: Spark[] = [];
    let nextBurst = 0;
    const fireworks = season === 'newyear';

    const makeFlake = (y = Math.random() * h): Flake => ({
      x: Math.random() * w,
      y,
      r: 0.8 + Math.random() * 2.2,
      vy: 0.35 + Math.random() * 0.9,
      drift: 0.3 + Math.random() * 0.8,
      phase: Math.random() * Math.PI * 2,
      a: 0.35 + Math.random() * 0.5,
    });

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas!.width = w * dpr;
      canvas!.height = h * dpr;
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Fewer flakes on small screens; lighter while fireworks run.
      const count = Math.round(Math.min(110, (w * h) / 16000) * (fireworks ? 0.5 : 1));
      flakes = Array.from({ length: count }, () => makeFlake());
    }

    function burst(now: number) {
      const x = w * (0.15 + Math.random() * 0.7);
      const y = h * (0.12 + Math.random() * 0.35);
      const hue = Math.floor(Math.random() * 360);
      const n = 46 + Math.floor(Math.random() * 20);
      for (let i = 0; i < n; i++) {
        const angle = (i / n) * Math.PI * 2;
        const speed = 1.4 + Math.random() * 2.4;
        sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 1, hue: hue + Math.random() * 40 - 20 });
      }
      nextBurst = now + 1200 + Math.random() * 2600;
    }

    let raf = 0;
    let last = 0;
    function frame(now: number) {
      raf = requestAnimationFrame(frame);
      if (now - last < FRAME_MS || document.hidden) return;
      const step = Math.min(3, (now - last) / 16.7); // keep speed steady at any frame rate
      last = now;
      ctx!.clearRect(0, 0, w, h);

      ctx!.fillStyle = '#fff';
      for (const f of flakes) {
        f.y += f.vy * step;
        f.phase += 0.012 * step;
        f.x += Math.sin(f.phase) * f.drift * 0.5 * step;
        if (f.y > h + 4) Object.assign(f, makeFlake(-4));
        if (f.x < -4) f.x = w + 4; else if (f.x > w + 4) f.x = -4;
        ctx!.globalAlpha = f.a;
        ctx!.beginPath();
        ctx!.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx!.fill();
      }

      if (fireworks) {
        if (now >= nextBurst) burst(now);
        for (const s of sparks) {
          s.x += s.vx * step;
          s.y += s.vy * step;
          s.vy += 0.035 * step; // gravity
          s.vx *= 0.985;
          s.life -= 0.012 * step;
          if (s.life <= 0) continue;
          ctx!.globalAlpha = s.life;
          ctx!.fillStyle = `hsl(${s.hue} 95% 65%)`;
          ctx!.fillRect(s.x - 1.2, s.y - 1.2, 2.4, 2.4);
        }
        sparks = sparks.filter(s => s.life > 0);
      }
      ctx!.globalAlpha = 1;
    }

    resize();
    window.addEventListener('resize', resize);
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      ctx.clearRect(0, 0, w, h);
    };
  }, [active, season]);

  if (!active) return null;
  return (
    <canvas ref={canvasRef} aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[60] h-screen w-screen" />
  );
}
