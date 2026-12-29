'use client';

import { useEffect, useRef, useState } from 'react';
import type { VideoReply, VideoSignal } from '@/lib/video-requests';
import { getBuildId } from '@/lib/build-version';
import styles from './video.module.css';

export default function VideoSource() {
  const host = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState<VideoSignal>();
  useEffect(() => {
    const token = location.hash.slice(1);
    if (!/^[a-f0-9]{64}$/.test(token)) return;
    const source = crypto.randomUUID();
    const build = getBuildId();
    const url = new URL(location.href);
    const target = url.searchParams.get('build');
    // Avoid a refresh loop if a cache briefly serves an old bundle.
    const retryAt = target && target !== build ? Date.now() + 60_000 : 0;
    let frame: HTMLIFrameElement | undefined;
    let current: VideoSignal | undefined;
    let closing: string | undefined;
    let event: 'playing' | 'ended' | 'failed' | 'closed' | 'long' | undefined;
    let seconds: number | undefined;
    let last = Date.now();
    let busy = false;
    let disposed = false;
    function clear() {
      frame?.remove();
      frame = undefined;
      setPlaying(undefined);
    }
    function receive(e: MessageEvent) {
      if (!frame || e.origin !== location.origin || e.source !== frame.contentWindow ||
          e.data?.channel !== 'elroy-video' || e.data.id !== current?.id) return;
      seconds = e.data.seconds;
      event = e.data.event === 'long' ? 'long' : e.data.event === 'playing' ? 'playing' : e.data.event === 'ended' ? 'ended' : 'failed';
      if (event === 'playing') setPlaying(current);
      else clear();
      void poll();
    }
    async function poll() {
      if (disposed || busy) return;
      busy = true;
      const sent = event;
      const canReload = !frame && !current && !closing && !sent && Date.now() >= retryAt;
      try {
        const res = await fetch('/api/videos', { method:'POST', signal:AbortSignal.timeout(3500),
          headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + token },
          body:JSON.stringify({ action:'heartbeat', source, run:closing ?? current?.run, event:sent, seconds, build, canReload }) });
        if (!res.ok) throw Error();
        const next: VideoReply = await res.json();
        if (disposed) return;
        last = Date.now();
        if (!next) {
          clear();
          current = closing = event = undefined;
        } else if ('reload' in next) {
          if (canReload && next.reload !== build) {
            url.searchParams.set('build', next.reload);
            url.searchParams.set('t', String(Date.now()));
            location.replace(url.href);
            disposed = true;
          }
        } else if ('close' in next) {
          clear();
          current = undefined;
          closing = next.close;
          event = 'closed';
        } else if (next.run === current?.run) {
          if (frame && (next.fire !== current.fire || next.trash !== current.trash || next.requestedBy !== current.requestedBy)) {
            current = next;
            if (event === 'playing') setPlaying(next);
          }
        } else if (/^[A-Za-z0-9_-]{11}$/.test(next.id)) {
          clear();
          closing = undefined;
          current = next;
          event = undefined;
          seconds = undefined;
          frame = document.createElement('iframe');
          frame.allow = 'autoplay; encrypted-media';
          frame.referrerPolicy = 'origin';
          frame.title = 'Host-selected YouTube video';
          frame.style.cssText = 'display:block;width:100vw;height:100vh;border:0';
          frame.src = '/elroy-video.html?v=10min&id=' + next.id;
          host.current?.appendChild(frame);
        }
      } catch {
        // A separate watchdog blanks the source even when requests hang.
      } finally {
        busy = false;
        if (event && sent !== event) void poll();
      }
    }
    window.addEventListener('message', receive);
    void poll();
    const timer = setInterval(() => {
      if (frame && Date.now() - last > 5500) {
        clear();
        event = 'failed';
      }
      void poll();
    }, 1500);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener('message', receive);
      clear();
    };
  }, []);
  return <>
    <div ref={host} />
    {playing && <div className={styles.credit}>
      {playing.requestedBy && <><span>Requested by</span><strong>@{playing.requestedBy}</strong></>}
      <span className={styles.fire}>🔥 !fire <strong>{playing.fire}</strong></span>
      <span className={styles.trash}>🗑️ !trash <strong>{playing.trash}</strong></span>
    </div>}
  </>;
}
